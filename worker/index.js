const DEFAULT_INQUIRY_DB_ID = "432cbfb5-3198-818c-8b44-df4b960d9a77";

function cleanEnv(value) {
  let s = String(value || "").trim().replace(/^["']|["']$/g, "");
  // Guard against accidentally pasting "KEY=value" from .env
  if (/^[A-Z0-9_]+=/i.test(s)) {
    s = s.slice(s.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
  }
  return s;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function richText(value) {
  const text = String(value || "").trim().slice(0, 2000);
  return text ? [{ type: "text", text: { content: text } }] : [];
}

function formatSummaryText(payload) {
  const rows = [
    ["ご相談の種類", payload.inquiryType],
    ["担当してほしい内容", payload.scopes.join(" / ")],
    ["件名", payload.subject],
    ["用途・公開時期", payload.usage],
    ["曲数・尺", payload.length],
    ["希望納期", payload.deadline],
    ["ご予算", payload.budget],
    ["参考URL", payload.refUrl],
    ["お名前", payload.org ? `${payload.name}（${payload.org}）` : payload.name],
    ["メールアドレス", payload.email],
    ["その他の連絡先", payload.otherContact],
    ["詳細", payload.detail],
  ].filter(([, v]) => Boolean(v));

  return rows.map(([k, v]) => `■ ${k}\n${v}`).join("\n\n");
}

async function createNotionInquiry(env, payload) {
  const dbId = cleanEnv(env.NOTION_INQUIRY_DB_ID) || DEFAULT_INQUIRY_DB_ID;
  const notionToken = cleanEnv(env.NOTION_TOKEN);
  const properties = {
    "件名（プロジェクト名・仮でOK）": {
      title: richText(payload.subject),
    },
    "お名前": { rich_text: richText(payload.name) },
    "メールアドレス": { email: payload.email },
    "詳細": { rich_text: richText(payload.detail) },
    "処理ステータス": { status: { name: "未処理" } },
  };

  if (payload.inquiryType) {
    properties["ご相談の種類"] = { select: { name: payload.inquiryType } };
  }
  if (payload.scopes.length > 0) {
    properties["担当してほしい内容"] = {
      multi_select: payload.scopes.map((name) => ({ name })),
    };
  }
  if (payload.org) properties["団体名"] = { rich_text: richText(payload.org) };
  if (payload.otherContact) {
    properties["その他の連絡先（Discord・Xなど）"] = {
      rich_text: richText(payload.otherContact),
    };
  }
  if (payload.usage) properties["用途・公開時期"] = { rich_text: richText(payload.usage) };
  if (payload.length) properties["曲数・尺"] = { rich_text: richText(payload.length) };
  if (payload.deadline) {
    properties["希望納期（時期の目安でも可）"] = {
      rich_text: richText(payload.deadline),
    };
  }
  if (payload.budget) {
    properties["ご予算（目安・応相談でも可）"] = {
      rich_text: richText(payload.budget),
    };
  }
  if (payload.refUrl) properties["参考URL"] = { url: payload.refUrl };

  const res = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${notionToken}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      parent: { database_id: dbId },
      properties,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Notion API error (${res.status}): ${errText}`);
  }

  return res.json();
}

async function sendResendEmail(env, message) {
  const resendKey = cleanEnv(env.RESEND_API_KEY);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${resendKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(message),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Resend API error (${res.status}): ${errText}`);
  }
  return res.json();
}

async function handleInquiry(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "リクエスト形式が正しくありません。" }, 400);
  }

  // Honeypot spam trap: silently succeed without touching Notion or sending mail
  if (body?.website && String(body.website).trim() !== "") {
    console.log(JSON.stringify({ event: "inquiry_honeypot_blocked" }));
    return json({ ok: true, emailed: false });
  }

  const payload = {
    inquiryType: String(body?.inquiryType || "").trim(),
    scopes: Array.isArray(body?.scopes)
      ? body.scopes.map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
      : [],
    subject: String(body?.subject || "").trim(),
    name: String(body?.name || "").trim(),
    org: String(body?.org || "").trim(),
    email: String(body?.email || "").trim(),
    otherContact: String(body?.otherContact || "").trim(),
    usage: String(body?.usage || "").trim(),
    length: String(body?.length || "").trim(),
    deadline: String(body?.deadline || "").trim(),
    budget: String(body?.budget || "").trim(),
    refUrl: String(body?.refUrl || "").trim(),
    detail: String(body?.detail || "").trim(),
  };

  if (!payload.subject || !payload.name || !payload.detail) {
    return json({ ok: false, error: "必須項目をご入力ください。" }, 400);
  }
  if (!payload.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
    return json({ ok: false, error: "有効なメールアドレスをご入力ください。" }, 400);
  }
  if (payload.refUrl && !/^https?:\/\//i.test(payload.refUrl)) {
    return json({ ok: false, error: "参考URLは https:// または http:// から始まる形式で入力してください。" }, 400);
  }

  const notionToken = cleanEnv(env.NOTION_TOKEN);
  if (!notionToken) {
    console.error(JSON.stringify({ event: "inquiry_missing_notion_token" }));
    return json({ ok: false, error: "サーバー設定が完了していません。" }, 500);
  }

  // 1. Register into Notion Inquiry.db
  let notionPage;
  try {
    notionPage = await createNotionInquiry(env, payload);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "inquiry_notion_failed",
        tokenLen: notionToken.length,
        startsWithNtn: notionToken.startsWith("ntn_"),
        message: String(err),
      })
    );
    return json({ ok: false, error: "受付処理に失敗しました。時間をおいて再度お試しください。" }, 502);
  }

  // 2. Send auto-reply receipt to submitter & notification email to owner via Resend
  let emailed = false;
  const resendKey = cleanEnv(env.RESEND_API_KEY);
  const mailFrom = cleanEnv(env.MAIL_FROM);
  const notifyTo = cleanEnv(env.NOTIFY_TO_EMAIL);
  if (resendKey && mailFrom) {
    const summaryText = formatSummaryText(payload);
    const mailTasks = [
      // Auto-reply copy to the sender
      sendResendEmail(env, {
        from: mailFrom,
        to: [payload.email],
        ...(notifyTo ? { reply_to: notifyTo } : {}),
        subject: `【Sceno Ichiro】お問い合わせを受け付けました（${payload.subject}）`,
        text: [
          `${payload.name} 様`,
          "",
          "このたびはお問い合わせいただきありがとうございます。",
          "以下の内容で受け付けいたしました。通常 2〜3 営業日以内にご返信いたします。",
          "",
          "----------------------------------------",
          summaryText,
          "----------------------------------------",
          "",
          "※ 本メールは自動送信の控えメールです。",
          "Sceno Ichiro",
          "https://www.scenoichiro.com/",
        ].join("\n"),
      }),
    ];

    // Notification email to Sceno Ichiro
    if (notifyTo) {
      mailTasks.push(
        sendResendEmail(env, {
          from: mailFrom,
          to: [notifyTo],
          reply_to: payload.email,
          subject: `【新規お問い合わせ】${payload.subject}（${payload.name}様）`,
          text: [
            "ウェブサイトから新しいお問い合わせが届きました。",
            notionPage?.url ? `Notion Inquiry.db: ${notionPage.url}` : "",
            "",
            "----------------------------------------",
            summaryText,
            "----------------------------------------",
          ]
            .filter(Boolean)
            .join("\n"),
        })
      );
    }

    const results = await Promise.allSettled(mailTasks);
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length > 0) {
      console.error(
        JSON.stringify({
          event: "inquiry_email_partial_failure",
          errors: failed.map((f) => String(f.reason)),
        })
      );
    } else {
      emailed = true;
    }
  }

  console.log(
    JSON.stringify({
      event: "inquiry_created",
      notionId: notionPage?.id || null,
      inquiryType: payload.inquiryType,
      emailed,
    })
  );

  return json({ ok: true, emailed });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/inquiry") {
      if (request.method === "POST") {
        return handleInquiry(request, env);
      }
      return json({ ok: false, error: "Method Not Allowed" }, 405);
    }

    return env.ASSETS.fetch(request);
  },
};

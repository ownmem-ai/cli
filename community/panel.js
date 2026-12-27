const $ = (s) => document.querySelector(s);
let key = "";
async function request(path, data) {
  const r = await fetch(path, {
    method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + key },
    body: data ? JSON.stringify(data) : undefined,
  });
  const result = await r.json();
  if (!r.ok) throw Error(result.error);
  return result;
}
const safe = (fn) => async (e) => {
  e?.preventDefault();
  $("#message").textContent = "";
  try {
    await fn();
  } catch (error) {
    $("#message").textContent = error.message;
  }
};
function add(parent, tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  parent.append(el);
  return el;
}
async function invite(account) {
  const result = await request("/invite", { account });
  $("#code").textContent = "仅交给授权设备，十分钟内有效，点击清除。 " + result.invite;
  setTimeout(() => {
    if ($("#code").textContent.includes(result.invite)) $("#code").textContent = "";
  }, 60000);
}
$("#code").onclick = () => ($("#code").textContent = "");
async function refresh() {
  const data = await request("/admin");
  $("#desk").hidden = false;
  $("#access").hidden = true;
  const root = $("#content");
  root.replaceChildren();
  for (const [name, label] of Object.entries({
    alerts: "今日异常 · 同一账号同类事件至少三次",
    accounts: "账号与配额",
    devices: "授权设备",
    cases: "申诉、举报与升级请求",
    queue: "公开内容审查",
    sources: "接入来源（自报）",
    retention: "跨日下载",
    upgrades: "套餐变更 · 非支付记录",
    activity: "近 30 天用量",
    audit: "管理记录",
  })) {
    const rows = name === "retention" ? [data[name]] : data[name];
    add(root, "h2", label + " · " + rows.length);
    for (const row of rows) {
      const card = add(root, "article", "");
      for (const [k, v] of Object.entries(row))
        if (v != null)
          add(
            card,
            "div",
            k +
              "　" +
              (k === "ts" || (typeof v === "number" && k === "created") ? new Date(v).toLocaleString() : v),
          );
      const button = (text, fn) => {
        add(card, "button", text).onclick = safe(fn);
      };
      function manage(text, action, plan) {
        button(text, async () => {
          if (!confirm(text + "？ " + row.id)) return;
          await request("/manage", { action, id: row.id, plan, reviewed: action === "publish" });
          await refresh();
        });
      }
      if (name === "accounts") {
        if (!row.blocked) button("添加授权设备", () => invite(row.id));
        manage(row.blocked ? "解除限制" : "限制账号", row.blocked ? "unblock" : "block");
        for (const p of ["free", "plus", "team"]) if (p !== row.plan) manage("调整为 " + p, "plan", p);
      }
      if (name === "devices") manage("撤销设备", "revoke");
      if (name === "queue") {
        if (row.status === "pending") manage("已核验内容与授权，公开并奖励", "publish");
        manage("拒绝或下架", "reject");
      }
      if (name === "cases") manage("处理完毕", "close");
    }
  }
}
$("#access").onsubmit = safe(async () => {
  key = $("input").value.trim();
  $("input").value = "";
  await refresh();
});
$("#refresh").onclick = safe(refresh);
$("#invite").onclick = safe(() => invite());
$("#logout").onclick = () => location.reload();

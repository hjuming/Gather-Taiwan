// Public gatherings list (home, map) and the contact form.
(() => {
  const section = document.querySelector("#public-events");
  if (section) {
    const day = new Intl.DateTimeFormat("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", weekday: "short" });
    const time = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const element = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const list = section.querySelector("ul");
    // Three outcomes: gatherings (list), none (section stays hidden), could
    // not find out (section shows a retry). Only the last one is an error.
    const failed = element("p", "error");
    failed.setAttribute("role", "alert");
    failed.hidden = true;
    const retry = element("button", "link", "重試");
    retry.type = "button";
    failed.append("讀取失敗。", retry);
    section.append(failed);

    // The list is only for gatherings still open for sign-up. The reply
    // may be up to a minute old, and the page may stay open far longer, so
    // each entry is checked against its closing time when drawn and the
    // list is drawn again the moment the next one closes.
    let closing = 0;
    const closesAt = (event) => Date.parse(event.closes_at || event.starts_at);
    const draw = (events) => {
      clearTimeout(closing);
      const open = events.filter((event) => closesAt(event) > Date.now());
      const next = Math.min(...open.map(closesAt));
      // setTimeout cannot wait longer than about 24 days.
      if (open.length > 0) closing = setTimeout(() => draw(open), Math.min(next - Date.now() + 50, 2 ** 31 - 1));
      list.replaceChildren();
      for (const event of open) {
        const start = new Date(event.starts_at);
        const when = `${day.format(start)} ${time.format(start)}`;
        const text = element("span");
        text.append(element("strong", "", event.title), element("span", "muted", [when, event.location_name].filter(Boolean).join("　")));
        const link = element("a", "item");
        link.href = `/app/e/${encodeURIComponent(event.slug)}`;
        link.append(text);
        // null means the count is unknown, which is not the same as 0.
        if (typeof event.going === "number") {
          link.append(element("strong", "", `${event.going}${event.capacity ? ` / ${event.capacity}` : ""} 人`));
        }
        const item = element("li");
        item.append(link);
        list.append(item);
      }
      failed.hidden = true;
      list.hidden = false;
      section.hidden = open.length === 0;
    };

    const load = async () => {
      retry.disabled = true;
      try {
        const response = await fetch("/app/api/public-events", { headers: { Accept: "application/json" } });
        const events = response.ok ? await response.json() : null;
        if (!Array.isArray(events)) throw new Error("unavailable");
        draw(events);
      } catch {
        list.hidden = true;
        failed.hidden = false;
        section.hidden = false;
      } finally {
        retry.disabled = false;
      }
    };
    retry.addEventListener("click", load);
    load();
  }

  const form = document.querySelector("[data-contact-form]");
  if (form) {
    const error = form.querySelector("[data-contact-error]");
    const submit = form.querySelector("[type='submit']");
    const idle = submit.textContent;
    // The mail keeps this many characters per field (functions/_shared/gather-email.js).
    const LIMIT = 1800;
    const fields = [...form.querySelectorAll("input:not([type='hidden']), select, textarea")];
    const lock = (locked) => {
      for (const field of fields) field.disabled = locked;
      submit.disabled = locked;
      submit.textContent = locked ? "送出中" : idle;
    };
    let sending = false;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (sending) return;
      // Read before locking: a disabled field is left out of FormData.
      const message = Object.fromEntries([...new FormData(form).entries()].map(([key, value]) => [key, String(value).trim()]));
      const long = fields.find((field) => field.value.trim().length > LIMIT);
      if (long) {
        // Say so rather than send a message the mail would cut short.
        error.textContent = `「${long.closest("label").firstChild.textContent.trim()}」請在 ${LIMIT} 字以內（目前 ${long.value.trim().length} 字）。`;
        error.hidden = false;
        return;
      }
      sending = true;
      // What was sent is what stays on screen until the answer comes back.
      lock(true);
      error.hidden = true;
      try {
        const response = await fetch("/api/contact", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(message),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error);
        // Sent: take the form, and the personal details in it, off the page.
        form.hidden = true;
        form.reset();
        document.querySelector("[data-contact-done]").hidden = false;
      } catch (failure) {
        // Not sent: everything typed stays, and the button works again.
        error.textContent = failure.message || "訊息暫時送不出去，請稍後再試。";
        error.hidden = false;
        lock(false);
        sending = false;
      }
    });
  }
})();

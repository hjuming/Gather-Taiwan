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
    fetch("/app/api/public-events", { headers: { Accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : []))
      .then((events) => {
        if (!Array.isArray(events) || events.length === 0) return;
        const list = section.querySelector("ul");
        for (const event of events) {
          const start = new Date(event.starts_at);
          const when = `${day.format(start)} ${time.format(start)}`;
          const text = element("span");
          text.append(element("strong", "", event.title), element("span", "muted", [when, event.location_name].filter(Boolean).join("　")));
          const link = element("a", "item");
          link.href = `/app/e/${encodeURIComponent(event.slug)}`;
          link.append(text);
          if (typeof event.going === "number") {
            link.append(element("strong", "", `${event.going}${event.capacity ? ` / ${event.capacity}` : ""} 人`));
          }
          const item = element("li");
          item.append(link);
          list.append(item);
        }
        section.hidden = false;
      })
      .catch(() => {});
  }

  const form = document.querySelector("[data-contact-form]");
  if (form) {
    const error = form.querySelector("[data-contact-error]");
    const submit = form.querySelector("[type='submit']");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      try {
        const response = await fetch("/api/contact", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.fromEntries(new FormData(form).entries())),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error);
        form.hidden = true;
        document.querySelector("[data-contact-done]").hidden = false;
      } catch (failure) {
        error.textContent = failure.message || "訊息暫時送不出去，請稍後再試。";
        error.hidden = false;
        submit.disabled = false;
      }
    });
  }
})();

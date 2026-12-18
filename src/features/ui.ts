export function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function errorPanel() {
  const element = node("p");
  element.setAttribute("role", "alert");
  return element;
}

export function action(text: string, handler: () => void | Promise<void>, error: HTMLElement, primary = false) {
  const button = node("button", text, primary ? "primary" : undefined);
  button.type = "button";
  button.addEventListener("click", () => {
    error.textContent = "";
    button.disabled = true;
    void Promise.resolve().then(handler).catch(cause => {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        error.textContent = cause instanceof Error ? cause.message : String(cause);
      }
    }).finally(() => { button.disabled = false; });
  });
  return button;
}

export function field(text: string, value = "", multiline = false) {
  const label = node("label", text);
  const input = multiline ? node("textarea") : node("input");
  input.value = value;
  label.append(input);
  return { label, input };
}

export function formSubmit(form: HTMLFormElement, error: HTMLElement, handler: () => Promise<void>, settled?: () => void) {
  form.addEventListener("submit", event => {
    event.preventDefault();
    const buttons = Array.from(form.querySelectorAll<HTMLButtonElement>("button[type=submit]"));
    buttons.forEach(button => { button.disabled = true; });
    error.textContent = "";
    void handler().catch(cause => {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) {
        error.textContent = cause instanceof Error ? cause.message : String(cause);
      }
    }).finally(() => {
      buttons.forEach(button => { button.disabled = false; });
      settled?.();
    });
  });
}

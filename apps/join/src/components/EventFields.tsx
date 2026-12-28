import type { EventAnswer } from "../lib/event-fields";
import type { EventFieldRow } from "../lib/types";

/** The host's extra sign-up questions. */
export default function EventFields({
  fields,
  answers,
  onChange,
}: {
  fields: EventFieldRow[];
  answers: Record<string, EventAnswer>;
  onChange: (key: string, value: EventAnswer) => void;
}) {
  return fields.map((field) => {
    const label = field.is_required ? field.label : `${field.label}（選填）`;
    const value = answers[field.field_key];
    const set = (next: EventAnswer) => onChange(field.field_key, next);

    if (field.field_type === "boolean") {
      return (
        <label key={field.id} className="check">
          <input type="checkbox" checked={value === true} onChange={(e) => set(e.target.checked)} />
          {label}
        </label>
      );
    }

    if (field.field_type === "multiple_choice") {
      const selected = Array.isArray(value) ? value : [];
      return (
        <fieldset key={field.id} className="field">
          <legend>{label}</legend>
          {(field.options ?? []).map((option) => (
            <label key={option} className="check">
              <input
                type="checkbox"
                checked={selected.includes(option)}
                onChange={(e) => set(e.target.checked ? [...selected, option] : selected.filter((item) => item !== option))}
              />
              {option}
            </label>
          ))}
        </fieldset>
      );
    }

    const text = typeof value === "string" ? value : "";
    return (
      <label key={field.id} className="field">
        {label}
        {field.field_type === "single_choice" ? (
          <select value={text} onChange={(e) => set(e.target.value)}>
            <option value="">請選擇</option>
            {(field.options ?? []).map((option) => <option key={option}>{option}</option>)}
          </select>
        ) : field.field_type === "long_text" ? (
          <textarea value={text} onChange={(e) => set(e.target.value)} rows={3} />
        ) : (
          <input type="text" value={text} onChange={(e) => set(e.target.value)} />
        )}
      </label>
    );
  });
}

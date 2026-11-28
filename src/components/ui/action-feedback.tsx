"use client";

import { useEffect, useRef } from "react";

/**
 * AKSİYON GERİ BİLDİRİMİ & FORM HATA ÖZETİ (F7.2):
 * Bir server action veya istemci formu tamamlandığında ya da doğrulama/yetki hatasıyla reddettiğinde
 * gösterilen erişilebilir durum şeridi.
 * - Hata durumunda (`error` / `errors` / `status === "error"`): `role="alert"`, `aria-live="assertive"`,
 *   `tabIndex={-1}` ve otomatik/kontrollü fokus ile kullanıcı girdisini sıfırlamadan odağı hata özetine taşır.
 * - Başarı durumunda (`flash` / `success` / `status === "success"`): `role="status"` ve `aria-live="polite"` kullanır.
 * - `flash` ve `success` eşanlamlı olarak %100 geriye dönük uyumludur.
 */

export interface ActionFieldError {
  fieldId?: string;
  fieldLabel?: string;
  message: string;
}

export interface ActionFeedbackProps {
  error?: string | null;
  errors?: ReadonlyArray<ActionFieldError | string>;
  flash?: string | null;
  success?: string | null;
  status?: "idle" | "error" | "success";
  title?: string;
  autoFocusError?: boolean;
  id?: string;
}

export function ActionFeedback({
  error,
  errors,
  flash,
  success,
  status,
  title,
  autoFocusError = true,
  id,
}: ActionFeedbackProps) {
  const errorRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedErrorKeyRef = useRef<string>("");

  const normalizedItems = (errors ?? [])
    .map((item) =>
      typeof item === "string"
        ? { message: item.trim() }
        : {
            fieldId: item.fieldId,
            fieldLabel: item.fieldLabel,
            message: item.message.trim(),
          },
    )
    .filter((item) => item.message.length > 0);

  const primaryError = typeof error === "string" && error.trim().length > 0 ? error.trim() : null;
  const hasError = Boolean(primaryError || normalizedItems.length > 0 || status === "error");
  const okMessage =
    typeof (flash ?? success) === "string" && (flash ?? success)!.trim().length > 0
      ? (flash ?? success)!.trim()
      : status === "success"
        ? "İşlem başarıyla kaydedildi."
        : null;

  const errorSignature = hasError
    ? [primaryError ?? "", ...normalizedItems.map((it) => `${it.fieldLabel ?? ""}:${it.message}`)].join("|")
    : "";

  useEffect(() => {
    if (!hasError) {
      lastFocusedErrorKeyRef.current = "";
      return;
    }
    if (!autoFocusError) {
      return;
    }
    if (lastFocusedErrorKeyRef.current !== errorSignature) {
      lastFocusedErrorKeyRef.current = errorSignature;
      errorRef.current?.focus();
    }
  }, [hasError, autoFocusError, errorSignature]);

  if (!hasError && !okMessage) return null;

  const resolvedErrorTitle = title ?? (primaryError ? `İşlem tamamlanmadı: ${primaryError}` : "İşlem tamamlanmadı: Lütfen formdaki hataları düzeltin.");

  return (
    <div className="space-y-2" id={id}>
      {hasError && (
        <div
          ref={errorRef}
          role="alert"
          aria-live="assertive"
          aria-atomic="true"
          tabIndex={-1}
          className="rounded-[8px] border px-3 py-2 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] focus:ring-2 focus:ring-[var(--focus)]"
          style={{
            borderColor: "color-mix(in srgb, var(--neg) 32%, var(--line))",
            background: "var(--neg-dim)",
            color: "var(--neg)",
          }}
          data-action-error=""
        >
          <p>{resolvedErrorTitle}</p>
          {normalizedItems.length > 0 && (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-[12.5px] font-normal">
              {normalizedItems.map((item, idx) => (
                <li key={`${item.fieldId ?? item.fieldLabel ?? "err"}-${idx}`}>
                  {item.fieldLabel ? <strong className="font-semibold">{item.fieldLabel}: </strong> : null}
                  <span>{item.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {okMessage && (
        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="rounded-[8px] border px-3 py-2 text-[13px] font-medium"
          style={{
            borderColor: "color-mix(in srgb, var(--pos) 32%, var(--line))",
            background: "var(--pos-dim)",
            color: "var(--pos)",
          }}
          data-action-flash=""
        >
          {okMessage}
        </p>
      )}
    </div>
  );
}

export const FormErrorSummary = ActionFeedback;

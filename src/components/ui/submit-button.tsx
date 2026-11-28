"use client";

import {
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useFormStatus } from "react-dom";

export interface SubmitButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  pendingLabel?: ReactNode;
  pendingText?: ReactNode;
  isLoading?: boolean;
  /** Senkron istemci `onSubmit` formlarında fiziksel çift tıklamayı koruyan kilit süresi (ms). */
  lockCooldownMs?: number;
  children: ReactNode;
}

/**
 * Merkezi sunucu ve istemci formu gönderim düğmesi (F-64 / F7.2):
 * 1) `useFormStatus().pending` senkron birinci milisaniyede henüz `true` olmadan art arda gelen
 *    ikinci tıklamayı senkron `clickLockRef` kalkanıyla (`event.preventDefault()`) kesin olarak engeller.
 * 2) İşlem sürerken `disabled`, `aria-busy={isBusy}` ve `data-submitting` durumlarını yayınlar;
 *    işlem tamamlandığında (`pending` -> `false` veya istemci kilit penceresi sonu) kilidi sıfırlar.
 * 3) Çift tıklamada düğme metninin seçilmesini/kopyalanmasını `select-none` ile önler.
 */
export function SubmitButton({
  pendingLabel,
  pendingText,
  isLoading = false,
  lockCooldownMs = 250,
  disabled,
  children,
  type = "submit",
  className,
  onClick,
  ...rest
}: SubmitButtonProps) {
  const { pending } = useFormStatus();
  const isBusy = Boolean(pending || isLoading);
  const isDisabled = Boolean(disabled || isBusy);

  const clickLockRef = useRef(false);
  const busyRef = useRef(isBusy);
  busyRef.current = isBusy;
  const unlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isBusy) {
      clickLockRef.current = true;
      if (unlockTimerRef.current != null) {
        clearTimeout(unlockTimerRef.current);
        unlockTimerRef.current = null;
      }
      return;
    }

    clickLockRef.current = false;
    if (unlockTimerRef.current != null) {
      clearTimeout(unlockTimerRef.current);
      unlockTimerRef.current = null;
    }
  }, [isBusy]);

  useEffect(() => {
    return () => {
      if (unlockTimerRef.current != null) {
        clearTimeout(unlockTimerRef.current);
        unlockTimerRef.current = null;
      }
    };
  }, []);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled || isBusy || clickLockRef.current) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    onClick?.(event);
    if (event.defaultPrevented) {
      return;
    }

    if (type !== "submit") {
      return;
    }

    const form = event.currentTarget.form;
    if (
      form &&
      !form.noValidate &&
      !event.currentTarget.formNoValidate &&
      typeof form.checkValidity === "function" &&
      !form.checkValidity()
    ) {
      return;
    }

    // Birinci milisaniyede senkron kilit: React `pending` henüz `true` olmadan gelen 2. tıklamayı durdurur.
    clickLockRef.current = true;

    if (unlockTimerRef.current != null) {
      clearTimeout(unlockTimerRef.current);
    }
    unlockTimerRef.current = setTimeout(() => {
      unlockTimerRef.current = null;
      if (!busyRef.current) {
        clickLockRef.current = false;
      }
    }, Math.max(0, lockCooldownMs));
  };

  const mergedClassName = className ? `select-none ${className}` : "select-none";

  return (
    <button
      {...rest}
      type={type}
      className={mergedClassName}
      disabled={isDisabled}
      aria-busy={isBusy}
      data-submitting={isBusy ? "true" : undefined}
      onClick={handleClick}
    >
      {isBusy ? (pendingLabel ?? pendingText ?? "İşleniyor…") : children}
    </button>
  );
}

"use client";

import type { ReactNode } from "react";
import { CheckCircle2 } from "lucide-react";

export default function NoticeDialog({
  open,
  title,
  message,
  buttonLabel = "OK",
  icon,
  tone = "success",
  zIndexClass = "z-[60]",
  onClose,
}: {
  open: boolean;
  title: string;
  message: string;
  buttonLabel?: string;
  icon?: ReactNode;
  tone?: "success" | "danger";
  zIndexClass?: string;
  onClose: () => void;
}) {
  if (!open) return null;

  const toneStyles =
    tone === "danger"
      ? {
          badge: "bg-rose-100 text-rose-600",
          button: "bg-rose-600 hover:bg-rose-700",
        }
      : {
          badge: "bg-emerald-100 text-emerald-600",
          button: "bg-emerald-600 hover:bg-emerald-700",
        };

  return (
    <div
      className={`fixed inset-0 ${zIndexClass} flex items-center justify-center bg-black/70 p-4 sm:p-6`}
      onClick={(event) => {
        event.stopPropagation();
        onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md overflow-hidden rounded-xl bg-white shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-col items-center px-6 pt-6 text-center">
          <span
            className={`flex h-12 w-12 items-center justify-center rounded-full ${toneStyles.badge}`}
          >
            {icon ?? <CheckCircle2 className="h-6 w-6" />}
          </span>
          <h2 className="mt-4 text-lg font-extrabold text-emerald-950">
            {title}
          </h2>
          <p className="mt-1.5 text-sm leading-6 text-gray-600">{message}</p>
        </div>

        <div className="mt-6 border-t border-gray-200 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className={`w-full rounded-lg px-4 py-2.5 text-sm font-bold text-white transition ${toneStyles.button}`}
          >
            {buttonLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

import { useState } from "react"
import ArcToast, { type ToastTone } from "./arc/toast/toast"

export interface ToastMessage {
  text: string
  key: number
  tone?: ToastTone
}

export function Toast({ toast }: { toast: ToastMessage | null }) {
  const [dismissedKey, setDismissedKey] = useState<number | null>(null)
  if (!toast) return null
  const open = dismissedKey !== toast.key
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-100 flex justify-center">
      <div className="pointer-events-auto w-full max-w-md">
        <ArcToast
          key={toast.key}
          title={toast.text}
          tone={toast.tone}
          open={open}
          onOpenChange={(next) => {
            if (!next) setDismissedKey(toast.key)
          }}
          duration={2200}
        />
      </div>
    </div>
  )
}

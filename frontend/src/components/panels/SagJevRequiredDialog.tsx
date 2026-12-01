import { Alert } from "../arc/alert/alert"
import { Button } from "../ui/Button"
import { PanelDialog } from "../ui/Dialog"

export function SagJevRequiredDialog({
  open,
  onClose,
  canAdmin,
  onOpenSettings,
}: {
  open: boolean
  onClose: () => void
  canAdmin: boolean
  onOpenSettings: () => void
}) {
  return (
    <PanelDialog open={open} onClose={onClose} title="SAG 检索" className="sm:max-w-[640px]">
      <div data-sag-jev-warning-dialog className="flex flex-col gap-4 px-5 py-6">
        <Alert tone="danger" title="需要先配置 Jev 协议模型">
          <span className="block text-xs leading-relaxed">
            SAG 检索模式依赖 Jev 协议模型（如 TypeSafe System One、Zleap 等）对候选原文进行多跳证据判断。当前尚未配置可用的 Jev 模型（Base URL、模型名与 API Key），无法切换到 SAG 模式。
            {!canAdmin && "请联系工作区管理员配置。"}
          </span>
        </Alert>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" type="button" onClick={onClose}>
            {canAdmin ? "取消" : "关闭"}
          </Button>
          {canAdmin && (
            <Button variant="default" size="sm" type="button" onClick={onOpenSettings}>
              前往模型设置
            </Button>
          )}
        </div>
      </div>
    </PanelDialog>
  )
}

import { getCsrfToken } from "@/lib/auth";
import { ExboItemPreviewClient } from "./preview-client";

export const dynamic = "force-dynamic";

export default function ItemsPage() {
  const csrfToken = getCsrfToken();
  return (
    <main className="page-shell">
      <header className="page-header">
        <p className="eyebrow">STALCRAFT Companion · T-206</p>
        <h1>Каталог предметов EXBO</h1>
        <p className="page-description">
          Сначала проверьте закреплённый архив и его состав. Сохранение карточек запускается
          отдельным подтверждаемым действием; мониторинг и игровые утверждения не создаются.
        </p>
      </header>
      <ExboItemPreviewClient csrfToken={csrfToken} />
    </main>
  );
}

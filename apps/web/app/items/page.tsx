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
          Проверка официального датасета предметов. Пока это только предварительный просмотр:
          карточки не сохраняются, мониторинг не запускается, игровые утверждения не создаются.
        </p>
      </header>
      <ExboItemPreviewClient csrfToken={csrfToken} />
    </main>
  );
}

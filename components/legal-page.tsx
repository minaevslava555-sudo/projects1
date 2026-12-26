import Link from "next/link";
import LanguageSwitcher from "@/components/language-switcher";
import "@/app/havenly.css";

export default function LegalPage({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <main className="havenly-landing min-h-screen bg-paper px-5 py-10 text-ink sm:px-8">
      <div className="mx-auto max-w-3xl">
        <div className="mb-8 flex items-center justify-between gap-4">
          <Link href="/" className="text-sm font-semibold tracking-[0.14em] text-olive uppercase">
            HAVENLY
          </Link>
          <LanguageSwitcher tone="onLight" />
        </div>
        <h1 className="font-display text-3xl font-medium">{title}</h1>
        <div className="mt-6 space-y-4 text-sm leading-relaxed text-muted">{children}</div>
      </div>
    </main>
  );
}

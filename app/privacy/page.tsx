import LegalPage from "@/components/legal-page";
import { getTranslations } from "next-intl/server";

export default async function PrivacyPage() {
  const t = await getTranslations("Legal");
  return (
    <LegalPage title={t("privacyTitle")}>
      <p>{t("incompleteNotice")}</p>
      <p>{t("privacyBody")}</p>
      <p>{t("ownerDataNeeded")}</p>
      <p>{t("contactPlaceholder")}</p>
    </LegalPage>
  );
}

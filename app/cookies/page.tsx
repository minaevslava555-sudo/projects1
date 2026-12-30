import LegalPage from "@/components/legal-page";
import { getTranslations } from "next-intl/server";

export default async function CookiesPage() {
  const t = await getTranslations("Legal");
  return (
    <LegalPage title={t("cookiesTitle")}>
      <p>{t("incompleteNotice")}</p>
      <p>{t("brandModel")}</p>
      <p>{t("cleaningContractorSlot")}</p>
      <p>{t("massageHandymanContractorSlot")}</p>
      <p>{t("cookiesBody")}</p>
      <p>{t("cookiesNecessary")}</p>
      <p>{t("cookiesAds")}</p>
      <p>{t("cookiesRetention")}</p>
      <p>{t("ownerDataNeeded")}</p>
      <p>{t("contactPlaceholder")}</p>
    </LegalPage>
  );
}

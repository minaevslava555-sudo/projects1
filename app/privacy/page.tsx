import LegalPage from "@/components/legal-page";
import { getTranslations } from "next-intl/server";

export default async function PrivacyPage() {
  const t = await getTranslations("Legal");
  return (
    <LegalPage title={t("privacyTitle")}>
      <p>{t("incompleteNotice")}</p>
      <p>{t("brandModel")}</p>
      <p>{t("cleaningContractorSlot")}</p>
      <p>{t("massageHandymanContractorSlot")}</p>
      <p>{t("controllerSlot")}</p>
      <p>{t("privacyBody")}</p>
      <p>{t("privacyData")}</p>
      <p>{t("privacyProcessors")}</p>
      <p>{t("privacyAds")}</p>
      <p>{t("privacyRetention")}</p>
      <p>{t("retentionSlot")}</p>
      <p>{t("privacyRights")}</p>
      <p>{t("privacyContactSlot")}</p>
      <p>{t("ownerDataNeeded")}</p>
      <p>{t("contactPlaceholder")}</p>
    </LegalPage>
  );
}

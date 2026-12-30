import LegalPage from "@/components/legal-page";
import { getTranslations } from "next-intl/server";

export default async function TermsPage() {
  const t = await getTranslations("Legal");
  return (
    <LegalPage title={t("termsTitle")}>
      <p>{t("incompleteNotice")}</p>
      <p>{t("termsIntro")}</p>
      <p>{t("brandModel")}</p>
      <p>{t("cleaningContractorSlot")}</p>
      <p>{t("massageHandymanContractorSlot")}</p>
      <p>{t("termsBooking")}</p>
      <p>{t("termsCancel")}</p>
      <p>{t("termsPricing")}</p>
      <p>{t("termsExtras")}</p>
      <p>{t("termsPayment")}</p>
      <p>{t("termsInvoices")}</p>
      <p>{t("termsComplaints")}</p>
      <p>{t("ownerDataNeeded")}</p>
      <p>{t("contactPlaceholder")}</p>
    </LegalPage>
  );
}

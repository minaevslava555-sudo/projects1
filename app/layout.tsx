import type { Metadata } from "next";
import { Figtree, Newsreader } from "next/font/google";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { AdsRuntimeProvider } from "@/components/ads-runtime-provider";
import CookieConsent from "@/components/cookie-consent";
import GoogleAdsTag from "@/components/google-ads-tag";
import { readGoogleAdsServerRuntime } from "@/lib/google-ads-server";
import { htmlLang, type AppLocale } from "@/i18n/config";
import "./globals.css";

const newsreader = Newsreader({
  subsets: ["latin"],
  variable: "--font-newsreader",
  display: "swap",
});

const figtree = Figtree({
  subsets: ["latin"],
  variable: "--font-figtree",
  display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("Meta");
  return {
    title: t("title"),
    description: t("description"),
  };
}

const THEME_BOOTSTRAP = `(function(){try{var t=localStorage.getItem("web-agent-theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(e){}})();`;

/** Local Consent Mode default only. Does not load gtag.js or send ad requests. */
const CONSENT_DEFAULT_BOOTSTRAP = `(function(){try{window.dataLayer=window.dataLayer||[];if(typeof window.gtag!=="function"){window.gtag=function(){window.dataLayer.push(arguments);};}if(!window.__havenlyConsentDefault){window.gtag("consent","default",{ad_storage:"denied",analytics_storage:"denied",ad_user_data:"denied",ad_personalization:"denied"});window.__havenlyConsentDefault=true;}}catch(e){}})();`;

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const locale = (await getLocale()) as AppLocale;
  const messages = await getMessages();
  const adsRuntime = readGoogleAdsServerRuntime();

  return (
    <html
      lang={htmlLang(locale)}
      data-theme="light"
      suppressHydrationWarning
      className={`${newsreader.variable} ${figtree.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
        <script dangerouslySetInnerHTML={{ __html: CONSENT_DEFAULT_BOOTSTRAP }} />
      </head>
      <body>
        <NextIntlClientProvider messages={messages}>
          <AdsRuntimeProvider runtime={adsRuntime}>
            {children}
            <CookieConsent />
            <GoogleAdsTag />
          </AdsRuntimeProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}

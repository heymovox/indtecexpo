import type { Metadata, Viewport } from "next";
import { Barlow_Condensed, IBM_Plex_Mono, Inter } from "next/font/google";
import Script from "next/script";
import "./globals.css";

import { Footer } from "@/components/layout/Footer";
import { Header } from "@/components/layout/Header";
import { MobileCTABar } from "@/components/layout/MobileCTABar";
import { ServiceWorkerRegister } from "@/components/layout/ServiceWorkerRegister";
import { getPublicEvents } from "@/data/events.server";
import { buildMetadata, JsonLd, organizationJsonLd, websiteJsonLd } from "@/lib/seo";

// The footer carries the edition calendar, so the layout reads the live list.
// The time-based revalidation is the backstop; saving an event in the
// dashboard also revalidates the public site on demand.
export const revalidate = 60;

const barlow = Barlow_Condensed({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  variable: "--font-barlow",
  display: "swap",
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-inter",
  display: "swap",
});

const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  ...buildMetadata({
    title: "INDTEC EXPO 2027 | Industrial Machine Tools and Engineering Technology Trade Fairs",
    description:
      "INDTEC EXPO 2027 — Industrial machine tools and engineering technology trade fairs across Bengaluru, Coimbatore and Hosur. Book a stall or register as a visitor.",
    path: "/",
  }),
  // app/favicon.ico and app/icon.png are picked up automatically by the file
  // convention; these fill in the iOS home-screen and Windows shortcut cases,
  // which read different files.
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "16x16 32x32 48x48", type: "image/x-icon" },
      { url: "/icon.png", type: "image/png", sizes: "512x512" },
    ],
    apple: [{ url: "/apple-icon.png", sizes: "180x180", type: "image/png" }],
    shortcut: "/favicon.ico",
  },
};

export const viewport: Viewport = {
  themeColor: "#071427",
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const events = await getPublicEvents();

  return (
    <html
      lang="en"
      // Browser extensions (dark-mode, translation, password managers) mutate
      // <html>/<body> before React hydrates, which trips error #418. Suppress
      // the warning on those two elements only; the app's own markup is still
      // checked everywhere else.
      suppressHydrationWarning
      className={`${barlow.variable} ${inter.variable} ${plexMono.variable} h-full antialiased`}
    >
      <body
        suppressHydrationWarning
        className="flex min-h-full flex-col bg-white font-sans text-navy-900 pb-14 lg:pb-0"
      >
        <noscript>
          <iframe
            src="https://www.googletagmanager.com/ns.html?id=GTM-TSTZWRP5"
            height="0"
            width="0"
            style={{ display: "none", visibility: "hidden" }}
          />
        </noscript>
        <Script
          id="gtm"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','GTM-TSTZWRP5');`,
          }}
        />
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-brand-700 focus:shadow-lg"
        >
          Skip to main content
        </a>

        <Header events={events} />

        <main
          id="main-content"
          className="flex-1"
          style={{ paddingTop: "var(--header-height)" }}
        >
          {children}
        </main>

        <Footer events={events} />
        <MobileCTABar />
        <ServiceWorkerRegister />

        <JsonLd data={organizationJsonLd()} />
        <JsonLd data={websiteJsonLd()} />
      </body>
    </html>
  );
}

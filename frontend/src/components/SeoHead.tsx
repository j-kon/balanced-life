import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import { useApp } from "../context/AppContext";
import {
  AUTHOR_NAME,
  PUBLISHER_NAME,
  SITE_NAME,
  SITE_ORIGIN,
  buildCanonicalUrl,
} from "../config/site";

type RouteSeoMeta = {
  title: string;
  description: string;
  indexable: boolean;
  ogType?: "website" | "book" | "profile" | "article";
  ogImage?: string;
  ogImageAlt?: string;
};

const DEFAULT_OG_IMAGE = `${SITE_ORIGIN}/og-card.png`;
const DEFAULT_OG_ALT =
  "The Balanced Life Devotional (2027 Edition) — 365 Days of Connecting with Jesus by Mrs. Adindu Ogechukwu Constance Nwisi";

const PUBLIC_SEO_ROUTES: Record<string, RouteSeoMeta> = {
  "/": {
    title: `${SITE_NAME} · 365-Day Youth & Young Adult Devotional`,
    description:
      "Growing up is a journey. Make every day count with 365 days of Scripture, reflection, prayer, and private accountability journaling for teenagers and young adults (ages 13–25).",
    indexable: true,
    ogType: "website",
  },
  "/about": {
    title: `About the Devotional · ${SITE_NAME}`,
    description:
      "Discover the 5-step daily rhythm of The Balanced Life Devotional (2027 Edition): Connect with Jesus, Learn, Reflect, Apply, and Track Your Growth.",
    indexable: true,
    ogType: "book",
  },
  "/about-author": {
    title: `About the Author (${AUTHOR_NAME}) · ${SITE_NAME}`,
    description: `Meet ${AUTHOR_NAME}, author of ${SITE_NAME} and founder of ${PUBLISHER_NAME} in Abuja, Nigeria.`,
    indexable: true,
    ogType: "profile",
  },
  "/themes": {
    title: `12 Monthly Devotional Themes · ${SITE_NAME}`,
    description:
      "Explore all twelve monthly themes guiding teenagers and young adults through faith, character, purpose, and wisdom in the 2027 edition.",
    indexable: true,
    ogType: "website",
  },
  "/library": {
    title: `Devotional Library & Free Sample · ${SITE_NAME}`,
    description:
      "Browse published readings and the free January 14, 2027 sample devotional from The Balanced Life Devotional.",
    indexable: true,
    ogType: "website",
  },
  "/sample": {
    title: `Read the January 14 Free Sample Devotional · ${SITE_NAME}`,
    description:
      "Read the free January 14, 2027 sample devotional — Scripture, reflection, prayer, and practical challenge from The Balanced Life Devotional.",
    indexable: true,
    ogType: "article",
  },
  "/pricing": {
    title: `Online Access & Printed Book Pricing · ${SITE_NAME}`,
    description:
      "Compare 12-month 2027 Online Reading Access (₦3,500) and the 2027 Printed Book Edition (₦5,000) with bulk church and school options.",
    indexable: true,
    ogType: "website",
  },
  "/digital-edition": {
    title: `2027 Digital Edition Online Access · ${SITE_NAME}`,
    description:
      "Unlock all 365 daily devotionals, private 5-step accountability journaling, and bookmarks on any device with home-screen installation and offline app-shell fallback.",
    indexable: true,
    ogType: "book",
  },
  "/bookstore": {
    title: `Order the 2027 Printed Book · ${SITE_NAME}`,
    description:
      "Order individual or bulk copies of The Balanced Life Devotional 2027 Printed Book for families, schools, churches, and youth fellowships.",
    indexable: true,
    ogType: "book",
  },
  "/install": {
    title: `Install the Balanced Life App (Android & iPhone) · ${SITE_NAME}`,
    description:
      "Add The Balanced Life Devotional Progressive Web App to your Android or iPhone home screen for fast app-like access, push reminders, and offline fallback support.",
    indexable: true,
    ogType: "website",
  },
  "/contact": {
    title: `Contact & Bulk Inquiries · ${SITE_NAME}`,
    description: `Contact ${PUBLISHER_NAME} in Abuja, Nigeria for reader support, printed book inquiries, and school or church bulk orders.`,
    indexable: true,
    ogType: "website",
  },
  "/privacy": {
    title: `Privacy Policy · ${SITE_NAME}`,
    description:
      "How The Balanced Life Devotional protects your personal account details, private accountability journals, and notification preferences.",
    indexable: true,
    ogType: "website",
  },
  "/terms": {
    title: `Terms of Use · ${SITE_NAME}`,
    description:
      "Terms of use for The Balanced Life Devotional online reading platform, printed book orders, and Cossy Teens Consult Enterprises services.",
    indexable: true,
    ogType: "website",
  },
};

const PRIVATE_ROUTE_TITLES: Array<[RegExp, string]> = [
  [/^\/dashboard/, `My Journey · ${SITE_NAME}`],
  [/^\/journal/, `My Growth Journal · ${SITE_NAME}`],
  [/^\/saved/, `Saved Readings · ${SITE_NAME}`],
  [/^\/notifications/, `Notifications · ${SITE_NAME}`],
  [/^\/subscription/, `My Online Access · ${SITE_NAME}`],
  [/^\/account/, `Account & Reminders · ${SITE_NAME}`],
  [/^\/read\//, `Daily Reading · ${SITE_NAME}`],
  [/^\/login/, `Sign In · ${SITE_NAME}`],
  [/^\/register/, `Create Reader Account · ${SITE_NAME}`],
  [/^\/forgot-password/, `Password Recovery · ${SITE_NAME}`],
  [/^\/reset-password/, `Reset Password · ${SITE_NAME}`],
  [/^\/unsubscribe/, `Email Preferences · ${SITE_NAME}`],
  [/^\/order-printed/, `Printed Order Status · ${SITE_NAME}`],
];

function upsertMeta(selector: string, attrs: Record<string, string>) {
  let el = document.head.querySelector<HTMLMetaElement>(selector);
  if (!el) {
    el = document.createElement("meta");
    document.head.appendChild(el);
  }
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
}

function upsertLink(rel: string, href: string) {
  let el = document.head.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement("link");
    el.setAttribute("rel", rel);
    document.head.appendChild(el);
  }
  el.setAttribute("href", href);
}

function upsertJsonLd(id: string, payload: Record<string, unknown> | null) {
  const existing = document.head.querySelector<HTMLScriptElement>(
    `script[type="application/ld+json"][data-seo-id="${id}"]`,
  );
  if (!payload) {
    existing?.remove();
    return;
  }
  const el = existing || document.createElement("script");
  el.type = "application/ld+json";
  el.setAttribute("data-seo-id", id);
  el.textContent = JSON.stringify(payload);
  if (!existing) {
    document.head.appendChild(el);
  }
}

export function SeoHead() {
  const { pathname } = useLocation();
  const { config } = useApp();

  useEffect(() => {
    const cleanPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
    const publicMeta = PUBLIC_SEO_ROUTES[cleanPath];
    const privateMatch = PRIVATE_ROUTE_TITLES.find(([re]) => re.test(cleanPath));

    const meta: RouteSeoMeta = publicMeta || {
      title: privateMatch ? privateMatch[1] : SITE_NAME,
      description:
        "The Balanced Life Devotional (2027 Edition) — 365 days of Scripture, reflection, prayer, and growth.",
      indexable: false,
      ogType: "website",
    };

    const canonical = buildCanonicalUrl(cleanPath);
    const ogImage = meta.ogImage || DEFAULT_OG_IMAGE;
    const ogImageAlt = meta.ogImageAlt || DEFAULT_OG_ALT;

    document.title = meta.title;
    upsertMeta('meta[name="description"]', {
      name: "description",
      content: meta.description,
    });
    upsertMeta('meta[name="robots"]', {
      name: "robots",
      content: meta.indexable
        ? "index, follow, max-image-preview:large"
        : "noindex, nofollow",
    });
    upsertLink("canonical", canonical);

    // Open Graph & social sharing metadata
    upsertMeta('meta[property="og:site_name"]', {
      property: "og:site_name",
      content: SITE_NAME,
    });
    upsertMeta('meta[property="og:locale"]', {
      property: "og:locale",
      content: "en_NG",
    });
    upsertMeta('meta[property="og:type"]', {
      property: "og:type",
      content: meta.ogType || "website",
    });
    upsertMeta('meta[property="og:title"]', {
      property: "og:title",
      content: meta.title,
    });
    upsertMeta('meta[property="og:description"]', {
      property: "og:description",
      content: meta.description,
    });
    upsertMeta('meta[property="og:url"]', {
      property: "og:url",
      content: canonical,
    });
    upsertMeta('meta[property="og:image"]', {
      property: "og:image",
      content: ogImage,
    });
    upsertMeta('meta[property="og:image:width"]', {
      property: "og:image:width",
      content: "1200",
    });
    upsertMeta('meta[property="og:image:height"]', {
      property: "og:image:height",
      content: "630",
    });
    upsertMeta('meta[property="og:image:alt"]', {
      property: "og:image:alt",
      content: ogImageAlt,
    });

    // Twitter / X Card
    upsertMeta('meta[name="twitter:card"]', {
      name: "twitter:card",
      content: "summary_large_image",
    });
    upsertMeta('meta[name="twitter:title"]', {
      name: "twitter:title",
      content: meta.title,
    });
    upsertMeta('meta[name="twitter:description"]', {
      name: "twitter:description",
      content: meta.description,
    });
    upsertMeta('meta[name="twitter:image"]', {
      name: "twitter:image",
      content: ogImage,
    });
    upsertMeta('meta[name="twitter:image:alt"]', {
      name: "twitter:image:alt",
      content: ogImageAlt,
    });

    // Structured data (JSON-LD) only on public indexable routes
    if (meta.indexable) {
      const onlineCheckoutActive = Boolean(
        config.payments.configured || config.settings.bankTransferEnabled,
      );
      const digitalAvail =
        config.settings.digitalEditionAvailability === "unavailable"
          ? "https://schema.org/OutOfStock"
          : !onlineCheckoutActive
            ? "https://schema.org/PreOrder"
            : "https://schema.org/InStock";
      const printedAvail =
        config.settings.hardcoverAvailability === "out_of_stock" ||
        config.settings.printedBookStockCount === 0
          ? "https://schema.org/OutOfStock"
          : config.settings.hardcoverAvailability === "preorder" || !onlineCheckoutActive
            ? "https://schema.org/PreOrder"
            : "https://schema.org/InStock";
      const digitalPriceNgn = String(
        Math.round((config.settings.digitalEditionPriceKobo || 350000) / 100),
      );
      const printedPriceNgn = String(
        Math.round((config.settings.hardcoverPriceKobo || 500000) / 100),
      );

      upsertJsonLd("org-website", {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Organization",
            "@id": `${SITE_ORIGIN}/#organization`,
            name: PUBLISHER_NAME,
            url: SITE_ORIGIN,
            logo: `${SITE_ORIGIN}/icon-512.png`,
            address: {
              "@type": "PostalAddress",
              addressLocality: "Abuja",
              addressCountry: "NG",
            },
          },
          {
            "@type": "WebSite",
            "@id": `${SITE_ORIGIN}/#website`,
            name: SITE_NAME,
            url: SITE_ORIGIN,
            publisher: { "@id": `${SITE_ORIGIN}/#organization` },
            inLanguage: "en",
          },
          {
            "@type": "Book",
            "@id": `${SITE_ORIGIN}/#book`,
            name: `${SITE_NAME} (2027 Edition)`,
            author: {
              "@type": "Person",
              name: AUTHOR_NAME,
            },
            publisher: { "@id": `${SITE_ORIGIN}/#organization` },
            bookEdition: "2027 Edition",
            inLanguage: "en",
            audience: {
              "@type": "PeopleAudience",
              suggestedMinAge: 13,
              suggestedMaxAge: 25,
            },
            image: `${SITE_ORIGIN}/brand/book-cover.png`,
            offers: [
              {
                "@type": "Offer",
                name: "2027 Online Reading Access (12 Months)",
                price: digitalPriceNgn,
                priceCurrency: "NGN",
                availability: digitalAvail,
                url: `${SITE_ORIGIN}/digital-edition`,
              },
              {
                "@type": "Offer",
                name: "2027 Printed Book Edition",
                price: printedPriceNgn,
                priceCurrency: "NGN",
                availability: printedAvail,
                url: `${SITE_ORIGIN}/bookstore`,
              },
            ],
          },
        ],
      });

      if (cleanPath === "/about-author") {
        upsertJsonLd("page-specific", {
          "@context": "https://schema.org",
          "@type": "Person",
          name: AUTHOR_NAME,
          worksFor: { "@id": `${SITE_ORIGIN}/#organization` },
          image: `${SITE_ORIGIN}/brand/author-profile.png`,
          url: canonical,
        });
      } else if (cleanPath === "/install") {
        upsertJsonLd("page-specific", {
          "@context": "https://schema.org",
          "@type": "WebApplication",
          name: SITE_NAME,
          applicationCategory: "LifestyleApplication",
          operatingSystem: "Android, iOS, Web",
          url: SITE_ORIGIN,
        });
      } else {
        upsertJsonLd("page-specific", null);
      }
    } else {
      upsertJsonLd("org-website", null);
      upsertJsonLd("page-specific", null);
    }
  }, [
    pathname,
    config.payments.configured,
    config.settings.bankTransferEnabled,
    config.settings.digitalEditionAvailability,
    config.settings.digitalEditionPriceKobo,
    config.settings.hardcoverAvailability,
    config.settings.hardcoverPriceKobo,
    config.settings.printedBookStockCount,
  ]);

  return null;
}

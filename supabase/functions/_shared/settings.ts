import type { SqlClient } from "./db.ts";

export type BankAccountSetting = {
  currency: "NGN" | "USD" | "GBP";
  label: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
};

export type AppSettings = {
  siteTitle: string;
  siteTagline: string;
  brandStatement: string;
  siteHeadline: string;
  siteSubheadline: string;
  targetAudience: string;
  organizationName: string;
  organizationDescription: string;
  authorName: string;
  authorTitle: string;
  authorBio: string;
  contactEmail: string;
  contactPhone: string;
  contactSecondaryPhone: string;
  contactWebsite: string;
  contactAddress: string;
  hardcoverPriceKobo: number;
  hardcoverAvailability: "available" | "preorder" | "out_of_stock";
  hardcoverNote: string;
  printedBookStockCount: number | null;
  deliveryPricingMode: "quotation_required" | "fixed_fee";
  defaultDeliveryFeeKobo: number | null;
  deliveryPolicyNote: string;
  digitalEditionPriceKobo: number;
  digitalPriceUsdCents: number | null;
  digitalPriceGbpPence: number | null;
  digitalEditionAvailability: "available" | "unavailable";
  digitalEditionScope: "edition_2027" | "includes_membership_updates";
  digitalAccessDurationMonths: number;
  digitalEditionNote: string;
  bulkDiscountNote: string;
  whatsappSupportNumber: string;
  whatsappSupportDisplay: string;
  bankTransferEnabled: boolean;
  bankTransferInstructions: string;
  bankAccounts: BankAccountSetting[];
  allowRegistration: boolean;
  enableAutoRenewal: boolean;
  renewalReminderDays: number;
};

const DEFAULT_SETTINGS: Record<string, string> = {
  siteTitle: "The Balanced Life Devotional",
  siteTagline:
    "Godliness for the heart. Wisdom for the journey. Growth for the whole person.",
  brandStatement: "Building Minds. Shaping Character. Creating Balanced Lives.",
  siteHeadline: "Growing up is a journey. Make every day count.",
  siteSubheadline:
    "365 Days of Connecting with Jesus with holistic development.",
  targetAudience: "Teenagers & Young Adults | Ages 13–25",
  organizationName: "Cossy Teens Consult Enterprises",
  organizationDescription:
    "Cossy Teens Consult Enterprises is a professional counselling and mentorship hub committed to helping teenagers and young adults grow with balance.",
  authorName: "Mrs. Adindu Ogechukwu Constance Nwisi",
  authorTitle:
    "Certified Counselling Practitioner & Lead Consultant, Cossy Teens Consult Enterprises",
  authorBio: "",
  contactEmail: "cossyteensconsult@gmail.com",
  contactPhone: "+2349055002143",
  contactSecondaryPhone: "+2349113708399",
  contactWebsite: "cossyteens.com",
  contactAddress: "Abuja, Nigeria",
  hardcoverPriceKobo: "500000",
  hardcoverAvailability: "available",
  hardcoverNote:
    "Printed copies of the 2027 edition are available at ₦5,000 for individual readers, parents, schools, churches, and youth organizations.",
  digitalEditionPriceKobo: "350000",
  digitalPriceUsdCents: "500",
  digitalPriceGbpPence: "400",
  digitalEditionAvailability: "available",
  digitalEditionScope: "edition_2027",
  digitalAccessDurationMonths: "12",
  digitalEditionNote:
    "One payment of ₦3,500 grants 12 calendar months of online reading access to the 2027 edition of The Balanced Life Devotional. Manual 12-month renewal is supported with no automatic recurring charges.",
  printedBookStockCount: "",
  deliveryPricingMode: "quotation_required",
  defaultDeliveryFeeKobo: "",
  deliveryPolicyNote:
    "Delivery charges depend on your delivery address and quantity. Submit your order details to receive a delivery quotation for your approval before payment.",
  bulkDiscountNote:
    "Bulk orders for parents, schools, churches, youth groups, and organizations qualify for a custom discount approved by the author.",
  whatsappSupportNumber: "+2349055002143",
  whatsappSupportDisplay: "0905 500 2143",
  bankTransferEnabled: "false",
  bankTransferInstructions:
    "Transfer the exact approved amount to one of the official Cossy Teens Consult accounts below, then submit your payment reference.",
  bankAccountsJson: "[]",
  allowRegistration: "true",
  enableAutoRenewal: "false",
  renewalReminderDays: "7",
};

function parseBankAccounts(raw?: string): BankAccountSetting[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // ignore malformed JSON
  }
  return [];
}

export async function getAppSettings(sql: SqlClient): Promise<AppSettings> {
  const rows = await sql`SELECT key, value FROM public.settings`;
  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    map[String(r.key)] = String(r.value);
  }
  const parseNullableInt = (raw?: string): number | null => {
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
  };
  return {
    siteTitle: map.siteTitle,
    siteTagline: map.siteTagline,
    brandStatement: map.brandStatement,
    siteHeadline: map.siteHeadline,
    siteSubheadline: map.siteSubheadline,
    targetAudience: map.targetAudience,
    organizationName: map.organizationName,
    organizationDescription: map.organizationDescription,
    authorName: map.authorName,
    authorTitle: map.authorTitle,
    authorBio: map.authorBio,
    contactEmail: map.contactEmail,
    contactPhone: map.contactPhone,
    contactSecondaryPhone: map.contactSecondaryPhone,
    contactWebsite: map.contactWebsite,
    contactAddress: map.contactAddress,
    hardcoverPriceKobo: Number(map.hardcoverPriceKobo) || 500000,
    hardcoverAvailability:
      map.hardcoverAvailability === "preorder" ||
      map.hardcoverAvailability === "out_of_stock"
        ? map.hardcoverAvailability
        : "available",
    hardcoverNote: map.hardcoverNote,
    printedBookStockCount: parseNullableInt(map.printedBookStockCount),
    deliveryPricingMode:
      map.deliveryPricingMode === "fixed_fee"
        ? "fixed_fee"
        : "quotation_required",
    defaultDeliveryFeeKobo: parseNullableInt(map.defaultDeliveryFeeKobo),
    deliveryPolicyNote: map.deliveryPolicyNote,
    digitalEditionPriceKobo: Number(map.digitalEditionPriceKobo) || 350000,
    digitalPriceUsdCents: parseNullableInt(map.digitalPriceUsdCents),
    digitalPriceGbpPence: parseNullableInt(map.digitalPriceGbpPence),
    digitalEditionAvailability:
      map.digitalEditionAvailability === "unavailable"
        ? "unavailable"
        : "available",
    digitalEditionScope:
      map.digitalEditionScope === "includes_membership_updates"
        ? "includes_membership_updates"
        : "edition_2027",
    digitalAccessDurationMonths: Math.max(
      1,
      Number(map.digitalAccessDurationMonths) || 12,
    ),
    digitalEditionNote: map.digitalEditionNote,
    bulkDiscountNote: map.bulkDiscountNote,
    whatsappSupportNumber: (map.whatsappSupportNumber || "+2349055002143").trim(),
    whatsappSupportDisplay: (map.whatsappSupportDisplay || "0905 500 2143").trim(),
    bankTransferEnabled: map.bankTransferEnabled === "true",
    bankTransferInstructions: map.bankTransferInstructions,
    bankAccounts: parseBankAccounts(map.bankAccountsJson),
    allowRegistration: map.allowRegistration !== "false",
    enableAutoRenewal: map.enableAutoRenewal === "true",
    renewalReminderDays: Number(map.renewalReminderDays) || 7,
  };
}

export async function updateAppSettings(
  sql: SqlClient,
  updates: Record<string, unknown>,
): Promise<AppSettings> {
  await sql.begin(async (tx) => {
    for (const [key, val] of Object.entries(updates)) {
      if (val === undefined) continue;
      const dbKey = key === "bankAccounts" ? "bankAccountsJson" : key;
      const dbVal =
        key === "bankAccounts"
          ? JSON.stringify(val)
          : val === null
            ? ""
            : String(val);
      await tx`
        INSERT INTO public.settings (key, value)
        VALUES (${dbKey}, ${dbVal})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      `;
    }
  });
  return await getAppSettings(sql);
}


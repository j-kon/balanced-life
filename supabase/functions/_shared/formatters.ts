export function formatAdminPlan(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    name: String(row.name || ""),
    months: Number(row.months || 12),
    amountKobo: Number(row.amount_kobo || 0),
    active: Boolean(row.active),
  };
}

export function formatAdminDevotional(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    date: String(row.date || ""),
    month: Number(String(row.date || "").slice(5, 7)) || 1,
    title: String(row.title || ""),
    theme: String(row.theme || ""),
    bibleText: String(row.bible_text || ""),
    memoryVerse: String(row.memory_verse || ""),
    reflection: String(row.reflection || ""),
    thinkAbout: String(row.think_about || ""),
    prayer: String(row.prayer || ""),
    challenge: String(row.challenge || ""),
    sample: Boolean(row.sample),
    published: Boolean(row.published),
    reviewStatus: String(row.review_status || "draft"),
    reviewerNotes: String(row.reviewer_notes || ""),
    authorNotes: String(row.reviewer_notes || row.author_notes || ""),
    updatedAt: String(row.updated_at || row.created_at || ""),
  };
}

export function formatAdminPayment(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    userName: row.user_name ? String(row.user_name) : undefined,
    email: row.user_email ? String(row.user_email) : undefined,
    subscriptionId: row.subscription_id ? Number(row.subscription_id) : null,
    planId: Number(row.plan_id || 0),
    planName: String(row.plan_name || "Membership"),
    amountKobo: Number(row.amount_kobo || 0),
    currency: String(row.currency || "NGN"),
    reference: String(row.reference || ""),
    provider: String(row.provider || "bank_transfer"),
    status: String(row.status || "pending"),
    renewalMode: String(row.renewal_mode || "manual"),
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
    createdAt: String(row.created_at || ""),
  };
}

export function formatAdminDigitalPurchase(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    userName: row.user_name ? String(row.user_name) : undefined,
    userEmail: row.user_email ? String(row.user_email) : undefined,
    productCode: String(row.product_code || "digital_2027"),
    productName: String(row.product_name || "The Balanced Life Devotional — 2027 Digital Edition"),
    amountKobo: Number(row.amount_kobo || 0),
    currency: String(row.currency || "NGN"),
    paymentCountry: String(row.payment_country || (row.currency === "USD" ? "US" : row.currency === "GBP" ? "GB" : "NG")),
    paymentMethod: String(row.payment_method || "bank_transfer"),
    reference: String(row.reference || ""),
    authorizationUrl: row.authorization_url ? String(row.authorization_url) : null,
    status: String(row.status || "pending"),
    durationMonths: Number(row.duration_months || 12),
    isRenewal: Boolean(row.is_renewal),
    transferReference: String(row.transfer_reference || ""),
    payerNote: String(row.payer_note || ""),
    adminNotes: String(row.admin_notes || ""),
    verifiedByAdminId: row.verified_by_admin_id ? Number(row.verified_by_admin_id) : null,
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function formatAdminPrintedOrder(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    orderNumber: String(row.order_number || ""),
    userId: row.user_id ? Number(row.user_id) : null,
    bulkOrderId: row.bulk_order_id ? Number(row.bulk_order_id) : null,
    fullName: String(row.full_name || ""),
    email: String(row.email || ""),
    phone: String(row.phone || ""),
    streetAddress: String(row.street_address || row.delivery_address || ""),
    deliveryAddress: String(row.street_address || row.delivery_address || ""),
    city: String(row.city || ""),
    state: String(row.state || ""),
    country: String(row.country || "Nigeria"),
    quantity: Number(row.quantity || 1),
    unitPriceKobo: Number(row.unit_price_kobo || 0),
    subtotalKobo: Number(row.subtotal_kobo || 0),
    deliveryFeeKobo:
      row.delivery_fee_kobo !== null && row.delivery_fee_kobo !== undefined
        ? Number(row.delivery_fee_kobo)
        : null,
    deliveryQuoteStatus: String(row.delivery_quote_status || "pending_quote"),
    finalTotalKobo:
      row.final_total_kobo !== null && row.final_total_kobo !== undefined
        ? Number(row.final_total_kobo)
        : null,
    paymentMethod: String(row.payment_method || "bank_transfer"),
    paymentStatus: String(row.payment_status || "pending"),
    paymentReference: String(row.payment_reference || ""),
    fulfillmentStatus: String(row.fulfillment_status || "new"),
    dispatchExceptionNote: String(row.dispatch_exception_note || ""),
    courierName: String(row.courier_name || ""),
    trackingReference: String(row.tracking_reference || ""),
    customerDeliveryNotes: String(row.customer_delivery_notes || ""),
    adminNotes: String(row.admin_notes || ""),
    verifiedByAdminId: row.verified_by_admin_id ? Number(row.verified_by_admin_id) : null,
    paidAt: row.paid_at ? String(row.paid_at) : null,
    shippedAt: row.shipped_at ? String(row.shipped_at) : null,
    deliveredAt: row.delivered_at ? String(row.delivered_at) : null,
    cancelledAt: row.cancelled_at ? String(row.cancelled_at) : null,
    refundedAt: row.refunded_at ? String(row.refunded_at) : null,
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function formatAdminBulkOrder(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: row.user_id ? Number(row.user_id) : null,
    contactName: String(row.contact_name || ""),
    organizationName: String(row.organization_name || ""),
    organizationType: String(row.organization_type || "other"),
    email: String(row.email || ""),
    phone: String(row.phone || ""),
    quantity: Number(row.quantity || 1),
    preferredFormat: String(row.preferred_format || "printed"),
    deliveryLocation: String(row.delivery_location || ""),
    notes: String(row.notes || ""),
    status: String(row.status || "new"),
    unitPriceKobo: Number(row.unit_price_kobo || 0),
    discountPercent:
      row.discount_percent !== null && row.discount_percent !== undefined
        ? Number(row.discount_percent)
        : null,
    quotedTotalKobo:
      row.quoted_total_kobo !== null && row.quoted_total_kobo !== undefined
        ? Number(row.quoted_total_kobo)
        : null,
    agreedTotalKobo:
      row.agreed_total_kobo !== null && row.agreed_total_kobo !== undefined
        ? Number(row.agreed_total_kobo)
        : null,
    quotationSummary: String(row.quotation_summary || ""),
    fulfillmentStatus: String(row.fulfillment_status || "pending"),
    trackingNote: String(row.tracking_note || ""),
    contactHistory: String(row.contact_history || ""),
    linkedPrintedOrderId: row.linked_printed_order_id ? Number(row.linked_printed_order_id) : null,
    adminNotes: String(row.admin_notes || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function formatAdminInquiry(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    name: String(row.name || ""),
    email: String(row.email || ""),
    phone: String(row.phone || ""),
    quantity: Number(row.quantity || 1),
    deliveryLocation: String(row.delivery_location || ""),
    message: String(row.message || ""),
    inquiryType: String(row.inquiry_type || "hardcover"),
    status: String(row.status || "new"),
    adminNotes: String(row.admin_notes || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

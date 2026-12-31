/**
 * Normalizes Argentine phone numbers to match the 10-digit format stored in
 * Protenice Supabase (`customers.phone` and `orders.customer_phone`).
 *
 * Examples:
 * - "5493511234567" -> "3511234567"
 * - "+54 9 11 15 2345-6789" -> "1123456789"
 * - "0351 15 1234567" -> "3511234567"
 */
export function normalizeArPhone(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('54') && digits.length >= 12) {
    digits = digits.slice(2);
    if (digits.startsWith('9') && digits.length >= 11) {
      digits = digits.slice(1);
    }
  }
  if (digits.startsWith('0') && digits.length >= 11) {
    digits = digits.slice(1);
  }

  // Strip local mobile prefix "15" after area code (2, 3, or 4 digits) when total length is 12.
  if (digits.length === 12) {
    for (const areaLen of [2, 3, 4]) {
      if (digits.slice(areaLen, areaLen + 2) === '15') {
        digits = digits.slice(0, areaLen) + digits.slice(areaLen + 2);
        break;
      }
    }
  }

  return digits;
}

/**
 * Formats a normalized 10-digit Argentine phone for WhatsApp Cloud API (`549<10digits>`).
 * Non-10-digit numbers are returned as digits only.
 */
export function toWhatsAppRecipient(raw: string): string {
  const normalized = normalizeArPhone(raw);
  if (normalized.length === 10) {
    return `549${normalized}`;
  }
  return raw.replace(/\D/g, '');
}

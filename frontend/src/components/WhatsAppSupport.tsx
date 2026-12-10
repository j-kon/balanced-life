import { MessageCircle } from "lucide-react";
import { useApp } from "../context/AppContext";

const supportMessage =
  "Hello, I would like to make an inquiry about The Balanced Life Devotional.";

export const whatsappSupportUrl =
  `https://wa.me/2349055002143?text=${encodeURIComponent(supportMessage)}`;

export function WhatsAppSupport() {
  const { config } = useApp();
  const intlNumber = (config.settings.whatsappSupportNumber || "+2349055002143").trim();
  const digits = intlNumber.replace(/\D/g, "") || "2349055002143";
  const displayNumber = (config.settings.whatsappSupportDisplay || "0905 500 2143").trim();
  const intlFormatted = intlNumber.startsWith("+234") && digits.length === 13
    ? `+234 ${digits.slice(3, 6)} ${digits.slice(6, 9)} ${digits.slice(9)}`
    : intlNumber;
  const href = `https://wa.me/${digits}?text=${encodeURIComponent(supportMessage)}`;

  return (
    <div className="whatsapp-support">
      <a
        className="whatsapp-support-link"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Chat on WhatsApp"
      >
        <MessageCircle size={18} aria-hidden="true" />
        <span>Chat on WhatsApp</span>
      </a>
      <span className="whatsapp-support-number">
        <span>{displayNumber}</span>{" "}
        <span>({intlFormatted})</span>
      </span>
    </div>
  );
}

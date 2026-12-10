import { Link } from "react-router-dom";
import { ArrowRight, ArrowUpRight, ShoppingBag } from "lucide-react";
import { useApp } from "../../context/AppContext";
import { Cover } from "../../components/Common";
import { OnlineAccessPaymentCard } from "../../components/OnlineAccessPayment";
import { money } from "../../api";

export function HomePage() {
  const { config } = useApp();
  const { settings } = config;

  return (
    <>
      <section className="hero hero-compact container">
        <div className="hero-copy">
          <span className="eyebrow">
            <span className="gold-line" />
            2027 Edition · {settings.organizationName}
          </span>
          <h1>{settings.siteHeadline}</h1>
          <p className="lead">
            A 365-day Christian devotional for teenagers and young adults—Scripture,
            reflection, and daily prayer for 2027.
          </p>
          <div className="actions">
            <a className="button" href="#online-access-payment">
              Get Online Access <ArrowRight size={17} aria-hidden="true" />
            </a>
            <Link className="button outline" to="/sample">
              Read Free Sample <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
          </div>
        </div>
        <div className="hero-art">
          <div className="orbit" aria-hidden="true" />
          <div className="book-display">
            <Cover />
          </div>
        </div>
      </section>

      <section
        className="container oa-home-section"
        aria-label="Online Access bank transfer payment"
      >
        <OnlineAccessPaymentCard id="online-access-payment" compact />
      </section>

      <section
        className="container home-printed-section"
        aria-label="Printed book edition"
      >
        <div className="panel home-printed-card">
          <div className="home-printed-copy">
            <span className="home-printed-icon" aria-hidden="true">
              <ShoppingBag size={20} />
            </span>
            <div>
              <h2>Prefer the Printed Book?</h2>
              <p>
                Hardcover 2027 edition · {money(settings.hardcoverPriceKobo)} per
                copy · Delivery available
              </p>
            </div>
          </div>
          <Link className="button outline small" to="/bookstore">
            Order Printed Book <ArrowRight size={15} aria-hidden="true" />
          </Link>
        </div>
      </section>
    </>
  );
}

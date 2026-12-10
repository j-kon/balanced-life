import { Link } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Heart,
  PenLine,
  Smartphone,
} from "lucide-react";
import { useApp } from "../../context/AppContext";
import {
  Cover,
  FiveStepFramework,
  UpcomingYearNotice,
} from "../../components/Common";
import { OnlineAccessPaymentCard } from "../../components/OnlineAccessPayment";
import { PricingSection } from "./CommercePages";
import { formatCurrency } from "../../api";

export function HomePage() {
  const { config, user } = useApp();
  const { settings } = config;
  const primaryPrice =
    config.onlineAccessPayment?.countries?.[0]?.formattedPrice ||
    formatCurrency(settings.digitalEditionPriceKobo, "NGN");
  return (
    <>
      <section className="hero container">
        <div className="hero-copy">
          <span className="eyebrow">
            <span className="gold-line" />
            {settings.organizationName}
          </span>
          <h1>{settings.siteHeadline}</h1>
          <p className="lead">
            A daily moment with God. Discover Scripture, reflect on what
            matters, and grow into a more balanced life with the 2027 devotional.
          </p>
          <div className="actions">
            <a className="button" href="#online-access-payment">
              Get Online Access · {primaryPrice}{" "}
              <ArrowRight size={18} aria-hidden="true" />
            </a>
            <Link className="button outline" to="/sample">
              Read Jan 14 free sample <ArrowUpRight size={16} aria-hidden="true" />
            </Link>
            {!user && (
              <Link className="text-link" to="/login">
                Existing subscriber? Sign in{" "}
                <ArrowRight size={15} aria-hidden="true" />
              </Link>
            )}
          </div>
          <div className="hero-note">
            <BookOpen size={18} aria-hidden="true" />
            <span>
              {settings.siteTagline}
              <br />
              <strong>By {settings.authorName}</strong>
            </span>
          </div>
        </div>
        <div className="hero-art">
          <div className="orbit" aria-hidden="true" />
          <div className="book-display">
            <Cover />
          </div>
          <div className="art-caption">
            <Heart size={22} aria-hidden="true" />
            <span>
              A daily companion.
              <br />
              <strong>A whole year of growth.</strong>
            </span>
          </div>
        </div>
      </section>
      <div className="container">
        <UpcomingYearNotice />
      </div>
      <section
        className="container section oa-home-section"
        aria-labelledby="home-online-access-heading"
      >
        <div className="section-heading oa-home-heading">
          <div>
            <span className="eyebrow">2027 Online Access</span>
            <h2 id="home-online-access-heading">
              Simple bank transfer.
              <br />
              Confirmed on WhatsApp.
            </h2>
          </div>
          <p>
            No account needed before you pay. Select your payment country, copy
            the official bank details, transfer, and send your receipt on
            WhatsApp for {settings.digitalAccessDurationMonths || 12} calendar
            months of online reading access.
          </p>
        </div>
        <OnlineAccessPaymentCard id="online-access-payment" />
      </section>
      <div className="journey-strip">
        <div className="container">
          <span>
            <BookOpen size={20} />
            365 days in the Word
          </span>
          <span>
            <PenLine size={20} />
            Your private growth journal
          </span>
          <span>
            <Smartphone size={20} />
            At home on your phone
          </span>
        </div>
      </div>
      <section className="container section">
        <div className="section-heading">
          <div>
            <span className="eyebrow">A simple daily rhythm</span>
            <h2>
              Read. Reflect.
              <br />
              Live what you learn.
            </h2>
          </div>
          <p>
            Take a few quiet minutes each day to connect with Jesus, discover
            something new, and put your faith into practice.
          </p>
        </div>
        <FiveStepFramework />
      </section>
      <PricingSection embedded />
      <section className="author-band">
        <div className="container author-content">
          <picture>
            <source type="image/webp" srcSet="/brand/author-profile.webp" />
            <img
              className="author-profile"
              src={config.authorPortrait || "/brand/author-profile.png"}
              alt={settings.authorName}
              width={600}
              height={900}
              loading="lazy"
              decoding="async"
            />
          </picture>
          <div>
            <span className="eyebrow">Meet the author</span>
            <h2>
              A heart for the
              <br />
              next generation.
            </h2>
            <p>
              <strong>{settings.authorName}</strong> is the author of{" "}
              {settings.siteTitle} and {settings.authorTitle}.
            </p>
            <p>
              A devotional companion for teenagers and young adults, presented
              by {settings.organizationName}.
            </p>
            <Link className="text-link" to="/about-author">
              Read the author&apos;s story <ArrowRight size={17} />
            </Link>
          </div>
        </div>
      </section>
      <section className="container section install-invite">
        <Smartphone size={32} />
        <div>
          <h2>Your quiet space, wherever you are.</h2>
          <p>
            Add Balanced Life to your Android or iPhone home screen. Sign in to
            find your readings, journal, and progress together.
          </p>
        </div>
        <Link className="button" to="/install">
          Install the app <ArrowRight size={17} />
        </Link>
      </section>
    </>
  );
}


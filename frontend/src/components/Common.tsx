import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ArrowUpRight,
  BookOpen,
  Bookmark,
  Calendar,
  CheckCircle2,
  Heart,
  Lock,
  Monitor,
  Moon,
  PenLine,
  Sparkles,
  Sun,
  TrendingUp,
} from "lucide-react";
import { useApp } from "../context/AppContext";
import { useTheme, type ThemePreference } from "../context/ThemeContext";
import { dateLabel, daysUntil2027 } from "../api";
import type { Entry } from "../types";

export const Loading = ({
  variant = "cards",
}: {
  variant?: "cards" | "dashboard" | "reading" | "list";
}) => {
  if (variant === "dashboard") {
    return (
      <div className="skeleton-dashboard" aria-label="Loading dashboard" role="status">
        <div className="sk-block sk-hero" />
        <div className="sk-kpi-row">
          <div className="sk-block sk-kpi" />
          <div className="sk-block sk-kpi" />
          <div className="sk-block sk-kpi" />
          <div className="sk-block sk-kpi" />
        </div>
        <div className="sk-block sk-card-lg" />
      </div>
    );
  }
  if (variant === "reading") {
    return (
      <div className="skeleton-reading" aria-label="Loading devotional" role="status">
        <div className="sk-block sk-eyebrow" />
        <div className="sk-block sk-title" />
        <div className="sk-block sk-verse" />
        <div className="sk-block sk-paragraph" />
        <div className="sk-block sk-paragraph short" />
      </div>
    );
  }
  if (variant === "list") {
    return (
      <div className="skeleton-list" aria-label="Loading items" role="status">
        <div className="sk-block sk-row" />
        <div className="sk-block sk-row" />
        <div className="sk-block sk-row" />
      </div>
    );
  }
  return (
    <div className="skeletons" aria-label="Loading" role="status">
      <div />
      <div />
      <div />
    </div>
  );
};

export const ErrorBox = ({ message }: { message: string }) =>
  message ? (
    <p className="error" role="alert">
      {message}
    </p>
  ) : null;

export function Empty({
  title = "A little space for what comes next",
  icon,
  action,
  compact = false,
  children,
}: {
  title?: string;
  icon?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={compact ? "empty empty-compact" : "empty"}>
      <div className="empty-icon" aria-hidden="true">
        {icon || <BookOpen size={compact ? 24 : 28} />}
      </div>
      <h3>{title}</h3>
      <p>{children}</p>
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export function Brand({ to = "/" }: { to?: string }) {
  const { config } = useApp();
  return (
    <Link
      to={to}
      className="brand"
      aria-label="The Balanced Life Devotional home"
    >
      <span className="brand-icon">
        <BookOpen size={23} />
      </span>
      <span>
        The Balanced Life
        <small>Devotional · {config.settings.organizationName}</small>
      </span>
    </Link>
  );
}

export function Cover() {
  const { config } = useApp();
  const webpSrc =
    config.cover && config.cover.endsWith(".png")
      ? config.cover.replace(/\.png$/, ".webp")
      : "/brand/book-cover.webp";
  return config.cover ? (
    <picture>
      <source type="image/webp" srcSet={webpSrc} />
      <img
        className="real-cover"
        src={config.cover}
        alt="The Balanced Life Devotional book cover"
        width={720}
        height={1080}
        fetchPriority="high"
        loading="eager"
        decoding="async"
      />
    </picture>
  ) : (
    <div className="cover-missing">
      <BookOpen size={48} strokeWidth={1} />
      <span>THE BALANCED LIFE</span>
      <span className="cover-title">
        2027 Devotional
        <br />
        Edition
      </span>
      <p>By {config.settings.authorName}</p>
      <small>{config.settings.organizationName}</small>
    </div>
  );
}

export function EntryCard({
  entry,
  locked = false,
}: {
  entry: Entry;
  locked?: boolean;
}) {
  return (
    <Link
      className={locked ? "entry-card locked" : "entry-card"}
      to={"/read/" + entry.id}
    >
      <div className="entry-top">
        <span>{dateLabel(entry.date)}</span>
        {locked ? (
          <Lock size={17} aria-label="Online access required" />
        ) : entry.completed ? (
          <CheckCircle2 size={18} />
        ) : entry.saved ? (
          <Bookmark size={18} />
        ) : (
          <BookOpen size={18} />
        )}
      </div>
      <h3>{entry.title}</h3>
      <p>{entry.theme || "Daily devotional"}</p>
      <div className="entry-bottom">
        <span>
          {locked
            ? "Locked · Online access required"
            : entry.sample
              ? "Free sample"
              : entry.completed
                ? "Completed"
                : "Daily reading"}
        </span>
        <ArrowUpRight size={18} />
      </div>
    </Link>
  );
}

export function ThemeSelector({
  variant = "full",
}: {
  variant?: "full" | "compact";
}) {
  const { preference, systemTheme, setPreference } = useTheme();
  const options: Array<{
    value: ThemePreference;
    label: string;
    detail: string;
    icon: typeof Sun;
  }> = [
    {
      value: "system",
      label: "System",
      detail: `System (Currently ${systemTheme})`,
      icon: Monitor,
    },
    { value: "light", label: "Light", detail: "Light", icon: Sun },
    { value: "dark", label: "Dark", detail: "Dark", icon: Moon },
  ];

  return (
    <div
      className={
        variant === "compact" ? "theme-selector compact" : "theme-selector"
      }
      role="group"
      aria-label="Color theme preference"
    >
      {options.map(({ value, label, detail, icon: Icon }) => {
        const active = preference === value;
        return (
          <button
            key={value}
            type="button"
            className={active ? "theme-option active" : "theme-option"}
            aria-pressed={active}
            onClick={() => setPreference(value)}
          >
            <Icon size={variant === "compact" ? 15 : 17} />
            <span>{variant === "compact" ? label : detail}</span>
          </button>
        );
      })}
    </div>
  );
}

export function UpcomingYearNotice() {
  const { config } = useApp();
  if (!config.isUpcomingYear) return null;
  const days = daysUntil2027(config.currentDate);
  const months = config.settings.digitalAccessDurationMonths || 12;
  return (
    <div className="notice upcoming-banner">
      <Calendar size={20} aria-hidden="true" />
      <div>
        <strong className="notice-heading">
          The 2027 Devotional Year begins January 1, 2027
          {days > 0 ? ` (${days} days away)` : ""}.
        </strong>
        <p>
          You are exploring the 2027 edition ahead of the new year. Read the
          free January 14 sample or unlock {months} calendar months of 2027
          online access with a one-time payment and no automatic recurring
          charge.
        </p>
      </div>
    </div>
  );
}

export const DAILY_GROWTH_STEPS = [
  {
    step: 1,
    title: "Connect with Jesus",
    description:
      "Begin your day by anchoring your heart in God's presence through Scripture and prayer.",
    icon: Heart,
  },
  {
    step: 2,
    title: "Learn",
    description:
      "Read today's Bible text, memory verse, and practical life teaching for your stage of growth.",
    icon: BookOpen,
  },
  {
    step: 3,
    title: "Reflect",
    description:
      "Pause with “Think About This” to examine your thoughts, choices, and spiritual walk honestly.",
    icon: PenLine,
  },
  {
    step: 4,
    title: "Apply",
    description:
      "Write down one practical action step you will live out today at home, school, campus, or work.",
    icon: Sparkles,
  },
  {
    step: 5,
    title: "Track Your Growth",
    description:
      "Mark your daily reading complete and build a steady 365-day record of spiritual and personal growth.",
    icon: TrendingUp,
  },
];

export function FiveStepFramework({ compact = false }: { compact?: boolean }) {
  return (
    <div
      className={compact ? "five-step-grid compact" : "five-step-grid"}
      aria-label="5-step daily growth experience"
    >
      {DAILY_GROWTH_STEPS.map(({ step, title, description, icon: Icon }) => (
        <article className="five-step-card" key={step}>
          <div className="five-step-top">
            <span className="step-badge">Step {step}</span>
            <Icon size={18} />
          </div>
          <h3>{title}</h3>
          <p>{description}</p>
        </article>
      ))}
    </div>
  );
}

export function PwaInstallBanner() {
  return null;
}

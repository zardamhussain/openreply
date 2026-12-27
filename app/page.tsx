import type { Metadata } from "next";
import "./landing.css";
import Link from "next/link";
import localFont from "next/font/local";
import { DemoNotice } from "@/components/demo-notice";
import ThemeToggle from "@/components/theme-toggle";

const geist = localFont({
  src: "../public/fonts/geist-latin.woff2",
  display: "swap",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "OpenReply - Instagram comment-to-DM automation",
  description:
    "Turn Instagram keyword comments into automatic private replies. Someone comments a keyword on your post or reel, and OpenReply sends them a DM.",
};

function ReplyPreview() {
  return (
    <figure
      className="or-preview"
      aria-label="Example campaign: a GUIDE comment triggers a private reply with a guide link"
    >
      <p className="or-post">
        Comment GUIDE below
        <br />
        and I’ll send you the link.
      </p>
      <div className="or-comment">
        <span className="or-avatar" aria-hidden="true">
          M
        </span>
        <div>
          <strong>maya.creates</strong>
          <p>GUIDE! need this 😍</p>
        </div>
      </div>
      <div className="or-message">
        <span>Private reply</span>
        <p>Hey Maya! Here’s the link 👇</p>
        <strong>Shop the new drop</strong>
      </div>
    </figure>
  );
}

const steps = [
  [
    "Connect your account",
    "Use an Instagram Business or Creator account. Personal accounts are not supported.",
  ],
  [
    "Set up a campaign",
    "Pick a post or reel, add keywords, and write the private reply.",
  ],
  [
    "OpenReply handles the rest",
    "Each match is queued, rate-limited, sent, and logged. Read and answer replies in the inbox.",
  ],
];

export default function Home() {
  return (
    <div id="top" className={`or-landing ${geist.className}`}>
      <a className="or-skip" href="#main">
        Skip to content
      </a>
      <DemoNotice variant="banner" />
      <header className="or-container or-header">
        <a className="or-wordmark" href="#top" aria-label="OpenReply home">
          OpenReply
        </a>
        <nav aria-label="Main navigation">
          <ThemeToggle />
          <Link className="or-signin" href="/login">
            Sign in
          </Link>
        </nav>
      </header>
      <main id="main">
        <section className="or-container or-hero">
          <div>
            <h1>Turn Instagram comments into private replies.</h1>
            <p className="or-lead">
              Someone comments a keyword on your post or reel, OpenReply sends
              them a DM automatically.
            </p>
            <Link className="or-button" href="/login">
              Get started
            </Link>
          </div>
          <ReplyPreview />
        </section>
        <section id="how" className="or-container or-section">
          <h2>How it works</h2>
          <ol className="or-steps">
            {steps.map(([title, description]) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{description}</p>
              </li>
            ))}
          </ol>
        </section>
      </main>
      <footer className="or-container or-footer">
        <span>OpenReply</span>
        <nav aria-label="Footer navigation">
          <Link href="/privacy">Privacy</Link>
          <Link href="/terms">Terms</Link>
          <Link href="/data-deletion">Data deletion</Link>
        </nav>
      </footer>
    </div>
  );
}

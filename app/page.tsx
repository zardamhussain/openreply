import type { Metadata } from "next";
import "./landing.css";
import Link from "next/link";
import localFont from "next/font/local";
import { DemoNotice } from "@/components/demo-notice";
import ThemeToggle from "@/components/theme-toggle";
import { zernioLink } from "@/lib/zernio-links";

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
    "Connect an Instagram Business or Creator account, directly or through Zernio.",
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
        <section id="connect" className="or-container or-section">
          <h2>Choose your connection</h2>
          <div className="or-providers">
            <article>
              <h3>Through Zernio</h3>
              <p>
                A managed connection from Zernio, a separate paid service. Add
                your Zernio API key in Settings, then choose the account to
                connect.
              </p>
              <p className="or-links">
                <a
                  href={zernioLink({ placement: "landing-setup" })}
                  rel="sponsored noopener noreferrer"
                  target="_blank"
                >
                  Explore Zernio
                </a>
              </p>
            </article>
            <article>
              <h3>Directly with Instagram</h3>
              <p>
                Sign in to Instagram and approve access. No Zernio account or
                subscription needed.
              </p>
            </article>
          </div>
        </section>
        <section className="or-container or-section">
          <h2>FAQ</h2>
          <div className="or-faq">
            <details>
              <summary>Do I need Zernio?</summary>
              <p>
                No. Zernio is an optional paid connection provider. You can
                connect directly with Instagram instead.{" "}
                <a
                  href={zernioLink({ placement: "landing-faq" })}
                  rel="sponsored noopener noreferrer"
                  target="_blank"
                >
                  Learn about Zernio
                </a>
                .
              </p>
            </details>
            <details>
              <summary>Which Instagram accounts can I connect?</summary>
              <p>
                Instagram Business and Creator accounts. Personal accounts
                are not supported. Connections use the official API, and
                Instagram’s platform policies still apply.
              </p>
            </details>
            <details>
              <summary>Are there differences between providers?</summary>
              <p>
                Yes. With Zernio, the post picker shows the latest 25 posts.
                Reporting needs its analytics add-on and synced data, and
                follower snapshots can be up to 24 hours old. Inbox previews
                are omitted when message direction is unavailable; opening
                threads and replying are supported.
              </p>
            </details>
          </div>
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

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
const GITHUB_URL = "https://github.com/diwenne/openreply";
const SUPPORT_URL = "https://buymeacoffee.com/diwen";
const SETUP_DOCS_URL = `${GITHUB_URL}/blob/main/docs/setup.md`;
const ZERNIO_DOCS_URL = `${GITHUB_URL}/blob/main/docs/zernio.md`;

const githubIconPath =
  "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z";

export const metadata: Metadata = {
  title: "OpenReply - Open source Instagram comment-to-DM automation",
  description:
    "A free, self-hosted ManyChat alternative. Turn Instagram keyword comments into automatic private replies. Connect through your own Meta app or through Zernio.",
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
    "Use Zernio or your own Meta app, with an Instagram Business or Creator account.",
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
          <a
            className="or-github"
            href={GITHUB_URL}
            target="_blank"
            rel="noreferrer"
            aria-label="View OpenReply on GitHub"
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d={githubIconPath} />
            </svg>
          </a>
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
              them a DM automatically. Free, open source, self-hosted.
            </p>
            <a className="or-button" href={SETUP_DOCS_URL}>
              Set up OpenReply
            </a>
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
        <section id="setup" className="or-container or-section">
          <h2>Choose your connection</h2>
          <p>
            Both options need your own web app, background worker, PostgreSQL,
            and Redis. OpenReply is free software; hosting and provider costs
            are separate.
          </p>
          <div className="or-providers">
            <article>
              <h3>Zernio</h3>
              <p>
                A managed Instagram connection and the simpler setup. No Meta
                app to create or review; OpenReply registers the webhook for
                you.
              </p>
              <p className="or-links">
                <a
                  href={zernioLink({ placement: "landing-setup" })}
                  rel="sponsored noopener noreferrer"
                  target="_blank"
                >
                  Explore Zernio
                </a>
                <a href={ZERNIO_DOCS_URL}>Setup & feature limits</a>
              </p>
            </article>
            <article>
              <h3>Your own Meta app</h3>
              <p>
                A direct connection with no Zernio account or subscription. You
                manage the app, its secrets, and App Review where required.
              </p>
              <p className="or-links">
                <a href={`${SETUP_DOCS_URL}#the-meta-app`}>
                  Follow the Meta guide
                </a>
              </p>
            </article>
          </div>
        </section>
        <section className="or-container or-section">
          <h2>FAQ</h2>
          <div className="or-faq">
            <details>
              <summary>Is OpenReply free?</summary>
              <p>
                Yes. OpenReply is MIT-licensed software with no software
                subscription or seat limits. You pay for your own
                infrastructure and any optional services you choose,
                including Zernio.
              </p>
            </details>
            <details>
              <summary>Can I use the public demo to send DMs?</summary>
              <p>
                No. Deploy your own instance first. The public demo shows
                the interface; it is not a hosted automation service. The{" "}
                <a href={SETUP_DOCS_URL}>setup guide</a> walks through both
                processes, the databases, and your provider choice.
              </p>
            </details>
            <details>
              <summary>Do I need Zernio?</summary>
              <p>
                No. Zernio is an optional paid connection provider. It
                can spare you setting up your own Meta app, while OpenReply
                still runs on your infrastructure. The direct Meta path
                stays available.{" "}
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
                threads and replying are supported. Read the{" "}
                <a href={ZERNIO_DOCS_URL}>provider guide</a> before
                choosing.
              </p>
            </details>
          </div>
        </section>
      </main>
      <footer className="or-container or-footer">
        <span>
          MIT licensed · Built by{" "}
          <a href="https://diwenhuang.ca">Diwen Huang</a>
        </span>
        <nav aria-label="Footer navigation">
          <a href={GITHUB_URL}>GitHub</a>
          <a href={SETUP_DOCS_URL}>Setup guide</a>
          <a href={SUPPORT_URL} target="_blank" rel="noreferrer">
            Buy me a coffee
          </a>
          <Link href="/privacy">Privacy</Link>
          <Link href="/terms">Terms</Link>
          <Link href="/data-deletion">Data deletion</Link>
        </nav>
      </footer>
    </div>
  );
}

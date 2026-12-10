import Link from "next/link";
import type { ReactNode } from "react";

function Icon({ d }: { d: string }) {
  return (
    <svg
      className="w-5 h-5"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={1.5}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

// NOTE: the "Priced for indies" pillar describes a cloud offering that is
// still only being explored. Keep it in step with the cloud answers in
// Faq.tsx and the intro copy in CloudInterestModal.tsx.
const pillars: { title: string; body: ReactNode; icon: ReactNode }[] = [
  {
    title: "Built by an indie",
    body: "No investors and no growth targets. The roadmap is shaped by the teams using Checkpoint, and the source is open, so you are never locked in.",
    icon: (
      <Icon d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
    ),
  },
  {
    title: "Priced for indies",
    body: "Self-hosting is free and fully featured. If a managed cloud launches, you only pay for people who were active that month, not every seat you ever invited.",
    icon: (
      <Icon d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3zM6 6h.008v.008H6V6z" />
    ),
  },
  {
    title: "Simple for indies",
    body: "One desktop app for artists and programmers, and a server you start with Docker Compose. No dedicated admin, and no terminal needed to lock a texture.",
    icon: (
      <Icon d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z" />
    ),
  },
  {
    title: "Built to scale",
    body: "Deduplicated storage on disk, S3, or R2, plus SSO and Horde builds. Grow from three people to a full studio without switching tools.",
    icon: (
      <Icon d="M2.25 18L9 11.25l4.306 4.307a11.95 11.95 0 015.814-5.519l2.74-1.22m0 0l-5.94-2.28m5.94 2.28l-2.28 5.941" />
    ),
  },
];

export default function IndieBuilt() {
  return (
    <section id="indie" className="relative py-32 overflow-hidden">
      {/* Divider glow */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-2/3 h-px bg-gradient-to-r from-transparent via-primary/30 to-transparent" />

      <div className="mx-auto max-w-6xl px-6 lg:px-8">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_1.15fr] gap-12 lg:gap-16 items-start">
          {/* Personal note */}
          <div>
            <p className="text-sm font-semibold uppercase tracking-wider text-primary mb-6">
              Made by an indie, for indies
            </p>

            <div className="flex items-center gap-5 mb-6">
              <span className="shrink-0 w-20 h-20 rounded-[28%] p-[3px] bg-gradient-to-br from-primary-light via-accent to-primary glow-primary-strong">
                <img
                  src="/mike-seese.webp"
                  alt="Mike Seese"
                  width={256}
                  height={256}
                  className="block w-full h-full rounded-[25%] object-cover border-[3px] border-background"
                />
              </span>
              <h2 className="text-3xl sm:text-4xl font-bold tracking-tight">
                Hi, I&apos;m{" "}
                <span className="bg-gradient-to-r from-primary-light to-accent bg-clip-text text-transparent">
                  Mike!
                </span>
              </h2>
            </div>

            <div className="space-y-4 text-lg text-muted leading-relaxed">
              <p>
                I make games at{" "}
                <a
                  href="https://incanta.dev"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground hover:text-primary-light transition-colors"
                >
                  Incanta
                </a>
                , and I built Checkpoint because my own projects needed version
                control that handled huge binary files without an enterprise
                price tag or a pile of Git LFS workarounds.
              </p>
              <p>
                Most version control for games comes from big companies or
                venture-backed startups. Checkpoint is one of the few made by a
                small indie studio, by someone who uses it on their own games
                and feels every rough edge firsthand.
              </p>
            </div>

            <aside className="mt-8 max-w-xl glass rounded-xl px-5 py-4 text-sm text-muted leading-relaxed border-l-2 border-l-primary">
              <p className="text-xs font-semibold uppercase tracking-wider text-primary-light mb-1">
                A note on &ldquo;we&rdquo;
              </p>
              <p>
                You&apos;ll see &ldquo;we&rdquo; around this site, but Incanta
                is just me plus the occasional contractor or volunteer who
                pitches in. I&apos;d rather be slightly inaccurate than leave a
                contributor out.
              </p>
            </aside>

            <p className="mt-8 text-sm text-muted">
              Questions, ideas, or just want to say hi?{" "}
              <Link href="/contact" className="text-primary-light hover:underline">
                Get in touch
              </Link>
              .
            </p>
          </div>

          {/* Pillars */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {pillars.map((p) => (
              <div
                key={p.title}
                className="group glass rounded-2xl p-6 transition-all duration-300 hover:bg-surface-hover hover:border-border-light"
              >
                <div className="mb-3 inline-flex items-center justify-center w-10 h-10 rounded-xl bg-primary/10 text-primary-light group-hover:bg-primary/20 transition-colors">
                  {p.icon}
                </div>
                <h3 className="text-base font-semibold mb-2">{p.title}</h3>
                <p className="text-sm text-muted leading-relaxed">{p.body}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

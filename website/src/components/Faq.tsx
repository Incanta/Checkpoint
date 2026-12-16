"use client";

import { type JSX, useState } from "react";
import CloudInterestModal from "./CloudInterestModal";

const faqs: {
  question: string;
  answer: (props: { onSubmitInterest: () => void }) => JSX.Element;
}[] = [
  {
    question:
      "Do you support large binary files like textures, meshes, or video?",
    answer: () => (
      <span>
        That&apos;s exactly what Checkpoint is built for. There are no
        artificial file size limits. Large binaries are stored and transferred
        efficiently without bloating history, unlike systems that bolt on LFS as
        an afterthought.
      </span>
    ),
  },
  {
    question:
      "Why the dual licensing? How does it compare to something like MIT? Can I use it for commercial projects?",
    answer: () => (
      <span>
        <strong>
          This is not legal advice; read the licenses for full details.
        </strong>
        <br />
        <br />
        Rest assured, if you&apos;re a commercial studio using Checkpoint{" "}
        <strong>internally</strong>, you can do so freely under the Elastic
        License 2.0; you won&apos;t have any payment or open source obligations.
        You could probably treat it like you would for MIT-licensed software.
        <br />
        <br />
        The Elastic License 2.0 primarily restricts you from providing &quot;the
        software to third parties as a hosted or managed service&quot;. This
        restriction is primarily to prevent you from hosting a monetized
        Software-as-a-Service (SaaS) platform under this license.
        <br />
        <br />
        If you need to provide a &quot;hosted or managed service&quot; to third
        parties, you can do so under the OSI-approved AGPLv3 license.{" "}
        <strong>
          NOTE: This license has more copyleft restrictions which may require
          you to open source more than you want. Please consult with a lawyer to
          see if it fits your use case.
        </strong>
        <br />
        <br />
        We chose this dual licensing approach to prevent the large hosting
        providers from financially benefiting from Checkpoint without
        significantly contributing back to the community.
        <br />
        <br />
        The clients (the desktop app, CLI, Unreal plugin, Horde plugin, and VS
        Code extension) are MIT-licensed instead, so you can modify them and
        build them into your own engine, editor, or tools without any copyleft
        obligations.
      </span>
    ),
  },
  // NOTE: This answer is partially duplicated in the intro copy of
  // CloudInterestModal.tsx. If you change the status of the cloud offering
  // here, update the modal too.
  {
    question: "Will there be a managed cloud service for Checkpoint?",
    answer: ({ onSubmitInterest }) => (
      <span>
        This is something we&apos;re actively exploring. You&apos;ll see some
        references to a hosted service in the source code, but we&apos;ve paused
        development to focus on the self-hosted experience and see if
        there&apos;s enough demand for a managed service.{" "}
        <button
          type="button"
          onClick={onSubmitInterest}
          className="text-primary-light hover:underline"
        >
          Register your interest
        </button>{" "}
        to help us gauge demand.
      </span>
    ),
  },
  {
    question: "Where are my files stored? Can I use S3?",
    answer: () => (
      <span>
        Wherever you choose. The server can keep file content on its own disk
        (the default, with no extra services), in a bucket on any
        S3-compatible store such as MinIO, AWS S3, or DigitalOcean Spaces, or
        in Cloudflare R2. With local disk or S3, clients go through your
        Checkpoint server; with R2, they talk to R2 directly. See the{" "}
        <a
          href="/docs/self-hosting/storage"
          className="text-primary-light hover:underline"
        >
          storage guide
        </a>
        .
      </span>
    ),
  },
  {
    question: "Is Checkpoint ready for my team?",
    answer: () => (
      <span>
        Checkpoint is in public beta. It&apos;s aimed at small teams (roughly 5
        to 20 people) who host their own server, and we use it for our own
        game development. Expect rough edges, keep regular backups
        of your server, and please{" "}
        <a
          href="https://github.com/Incanta/Checkpoint/issues"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary-light hover:underline"
        >
          report bugs on GitHub
        </a>
        ; the desktop app and CLI can collect a redacted log bundle to attach.
        The{" "}
        <a
          href="/docs/getting-started/beta"
          className="text-primary-light hover:underline"
        >
          beta guide
        </a>{" "}
        covers what to expect.
      </span>
    ),
  },
  {
    question: "Which platforms are supported?",
    answer: () => (
      <span>
        The desktop app and CLI run on Windows (x64), macOS (Apple Silicon and
        Intel), and Linux (.deb and .rpm packages for x64). Standalone CLI
        packages are available for build machines and CI. The server runs
        anywhere Docker does, using the Docker Compose bundle from each
        release.
      </span>
    ),
  },
  {
    question: "What's the catch?",
    answer: () => (
      <span>
        There is no catch! Originally we were planning on running a managed
        cloud service for Checkpoint, but we&apos;ve paused that for the
        foreseeable future to focus on our own internal game development.
        We&apos;ve open-sourced all of our Checkpoint work to give back to the
        community. As a small indie studio ourselves, we know how much
        affordable, high-quality tools can help out.
      </span>
    ),
  },
];

function FaqItem({
  question,
  answer,
  onSubmitInterest,
}: {
  question: string;
  answer: (props: { onSubmitInterest: () => void }) => JSX.Element;
  onSubmitInterest: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="glass rounded-2xl overflow-hidden transition-all duration-300">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between gap-4 px-6 py-5 text-left hover:bg-surface-hover transition-colors"
        aria-expanded={open}
      >
        <span className="text-sm font-medium">{question}</span>
        <svg
          className={`w-4 h-4 text-muted shrink-0 transition-transform duration-300 ${open ? "rotate-180" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>

      <div
        className={`grid transition-all duration-300 ease-in-out ${open ? "grid-rows-[1fr]" : "grid-rows-[0fr]"}`}
      >
        <div className="overflow-hidden">
          <p className="px-6 pb-5 text-sm text-muted leading-relaxed">
            {answer({ onSubmitInterest })}
          </p>
        </div>
      </div>
    </div>
  );
}

export default function Faq() {
  const [modalOpen, setModalOpen] = useState(false);

  return (
    <section id="faq" className="relative py-32 overflow-hidden">
      {/* Divider glow */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-2/3 h-px bg-gradient-to-r from-transparent via-primary/30 to-transparent" />

      <div className="mx-auto max-w-3xl px-6 lg:px-8">
        {/* Section header */}
        <div className="text-center mb-12">
          <p className="text-sm font-semibold uppercase tracking-wider text-primary mb-3">
            FAQ
          </p>
          <h2 className="text-3xl sm:text-4xl font-bold tracking-tight mb-4">
            Frequently asked questions
          </h2>
        </div>

        {/* Accordion */}
        <div className="space-y-3">
          {faqs.map((faq) => (
            <FaqItem
              key={faq.question}
              question={faq.question}
              answer={faq.answer}
              onSubmitInterest={() => setModalOpen(true)}
            />
          ))}
        </div>
      </div>

      <CloudInterestModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
      />
    </section>
  );
}

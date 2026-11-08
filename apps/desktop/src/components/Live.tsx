import { Logo } from "./Logo";

/**
 * While Heed works on an answer: the mark, then what it is doing, with a soft light passing over
 * the words (a gradient mask on a 1.6s loop; still under reduced motion). A polite status.
 */
export function LiveStatus({ label }: { label: string }) {
  return (
    <p className="live-status" role="status">
      <Logo size={16} />
      <span className="live-shimmer">{label}</span>
    </p>
  );
}

/**
 * Streaming text, word by word: each word mounts once and fades in (80ms, no slide), so new
 * words arrive softly while the ones already shown stay still. Plain text: the finished answer
 * is rendered properly once it's done.
 */
export function StreamWords({ text }: { text: string }) {
  const parts = text.split(/(\s+)/);
  return (
    <>
      {parts.map((p, i) =>
        /^\s+$/.test(p) || p === "" ? (
          p
        ) : (
          <span key={i} className="stream-word">
            {p}
          </span>
        ),
      )}
    </>
  );
}

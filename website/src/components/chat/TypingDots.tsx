/**
 * TypingDots — the one set of three bouncing dots that means "a reply is being
 * typed", wherever the dashboard says it: the crewmate chat's typing bubble
 * (`CrewmateLiveActivity`) and the thread panel's "<name> is replying" row.
 *
 * Decorative only: the host supplies the words (a caption, a status row), so
 * the dots are `aria-hidden`. Colour is `currentColor`, so a host paints them
 * by setting its own text colour. Motion is `.typing-dots` in index.css; the
 * global reduced-motion rule ends it on its first frame, which is the resting
 * style.
 */
export default function TypingDots({ size = 'md' }: {
  /** `md` (8px) sits on a text line in a bubble; `sm` (6px) sits inline beside a 12px label. */
  size?: 'sm' | 'md'
}) {
  return (
    <span className={`typing-dots typing-dots-${size}`} aria-hidden="true">
      <span /><span /><span />
    </span>
  )
}

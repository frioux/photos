// The mark that sits before every smart tag's name, so that one is never taken for a tag.
export const Sparkle = () => (
  <svg class="sparkle" viewBox="0 0 16 16" aria-hidden="true">
    <path fill="currentColor" d="M8 0c.7 4.5 3.5 7.3 8 8-4.5.7-7.3 3.5-8 8-.7-4.5-3.5-7.3-8-8 4.5-.7 7.3-3.5 8-8z" />
  </svg>
);

export const SmartName = ({ name }: { name: string }) => (
  <span class="smartname">
    <Sparkle />
    <span>{name}</span>
  </span>
);

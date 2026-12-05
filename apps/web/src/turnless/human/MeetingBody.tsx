import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";

export function MeetingBody({ body }: { body: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    if (!expanded && ref.current)
      setClipped(ref.current.scrollHeight > ref.current.clientHeight + 1);
  }, [body, expanded]);
  return (
    <>
      <p
        ref={ref}
        className={`whitespace-pre-line text-sm leading-normal ${expanded ? "" : "line-clamp-8"}`}
      >
        {body.split(/(https?:\/\/[^\s<>]+)/g).map((part, index) =>
          /^https?:\/\//.test(part) ? (
            <a
              key={index}
              href={part}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              {part}
            </a>
          ) : (
            part
          ),
        )}
      </p>
      {(clipped || expanded) && (
        <Button size="xs" variant="ghost" onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : "Show more"}
        </Button>
      )}
    </>
  );
}

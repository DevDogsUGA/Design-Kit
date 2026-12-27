import { useState } from "react";
import type { ShownImages } from "./images";

/** The images of one story, below its preview. */
export function BeforeAfter({
  shown,
  folder,
  title,
}: {
  shown: ShownImages;
  /** The address of the folder with the images. */
  folder: string;
  /** Names the component, the story and the theme. */
  title: string;
}) {
  return (
    <section className="beforeAfter" aria-label="Before and after">
      <h3>Before and after</h3>
      {shown.kind === "note" ? (
        <p>{shown.text}</p>
      ) : (
        <>
          <p>{shown.text}</p>
          <div className="pair">
            {shown.before !== null && (
              <BuiltImage
                key={shown.before}
                name="Before"
                {...{ title, src: new URL(shown.before, folder).href }}
              />
            )}
            <BuiltImage
              key={shown.after}
              name="After"
              {...{ title, src: new URL(shown.after, folder).href }}
            />
          </div>
          <small>
            The build of the pull request took{" "}
            {shown.before === null ? "this image" : "these images"} on a page of{" "}
            {shown.width} by {shown.height} pixels.
          </small>
        </>
      )}
    </section>
  );
}

/** The link shows the image at its real size. */
function BuiltImage({
  name,
  title,
  src,
}: {
  name: "Before" | "After";
  title: string;
  src: string;
}) {
  const [isMissing, setMissing] = useState(false);
  return (
    <figure>
      <figcaption>{name}</figcaption>
      {isMissing ? (
        <p>This image is missing or damaged.</p>
      ) : (
        <a href={src} target="_blank" rel="noreferrer">
          <img
            src={src}
            alt={`${name}: ${title}`}
            onError={() => setMissing(true)}
          />
        </a>
      )}
    </figure>
  );
}

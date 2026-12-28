import { useState } from "react";
import { type ShownImages, textOfLoaded } from "./images";

/** The images of one story, below its preview. */
export function BeforeAfter({
  shown,
  folder,
  version,
  title,
}: {
  shown: ShownImages;
  /** The address of the folder with the images. */
  folder: string;
  /** Each build gives the files the same names, and a browser keeps them. */
  version: string | null;
  /** Names the component, the story and the theme. */
  title: string;
}) {
  /** The names of the files. Each one is of one story and theme. */
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const imageOf = (name: "Before" | "After", file: string) => {
    const url = new URL(file, folder);
    if (version !== null) url.searchParams.set("build", version.slice(0, 16));
    return (
      <BuiltImage
        key={file}
        {...{ name, title, src: url.href }}
        onLoad={() => setLoaded((before) => new Set(before).add(file))}
      />
    );
  };
  return (
    <section className="beforeAfter" aria-label="Before and after">
      <h3>Before and after</h3>
      {shown.kind === "note" ? (
        <p>{shown.text}</p>
      ) : (
        <>
          <p role="status">{textOfLoaded(shown, loaded)}</p>
          <div className="pair">
            {shown.before !== null && imageOf("Before", shown.before)}
            {imageOf("After", shown.after)}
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
  onLoad,
}: {
  name: "Before" | "After";
  title: string;
  src: string;
  onLoad: () => void;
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
            {...{ src, onLoad }}
            alt={`${name}: ${title}`}
            onError={() => setMissing(true)}
          />
        </a>
      )}
    </figure>
  );
}

/* global structuredClone */
// Comments in memory, between the page and the real review server. It exists only
// until the server has them. Then delete this file and its three uses in
// review-comments-check.mjs, which are marked with "FAKE".
const ADDRESS = /\/_design-kit\/review(\?.*)?$/;
const REVIEWER = { role: "human", name: "Grace Hopper" };
const AGENT = { role: "agent", name: "Claude" };

export async function fakeComments(page) {
  const comments = [];
  let changes = 0;
  let count = 0;
  let hasAgent = false;
  /** Sources that the page can still have, to know an old one. */
  let last = null;

  const isBlocking = ({ severity, isResolved }) =>
    severity === "blocking" && !isResolved;
  const variationOf = ({ place }) =>
    place && !place.design && Object.keys(place.props).length === 0
      ? `${place.story}/${place.device}/${place.theme}`
      : null;
  function withComments(state) {
    const items = Object.fromEntries(
      Object.entries(state.items).map(([id, review]) => {
        const blocking = comments.filter(
          (comment) => comment.item === id && isBlocking(comment),
        );
        if (blocking.length === 0) return [id, review];
        const keys = blocking.map(variationOf);
        const text = `Resolve ${blocking.length} blocking comment${blocking.length === 1 ? "" : "s"}.`;
        return [
          id,
          {
            ...review,
            status: "feedback",
            missing: [
              ...review.missing.filter(({ step }) => step !== "approve"),
              { step: "comments", text },
            ],
            variations: review.variations.map((variation) =>
              keys.includes(variation.key)
                ? { ...variation, isApproved: false }
                : variation,
            ),
          },
        ];
      }),
    );
    last = {
      ...{ ...state, items, comments: structuredClone(comments), hasAgent },
      revision: state.revision * 1000 + changes,
    };
    return last;
  }
  function touch(comment) {
    changes += 1;
    comment.version = String(changes);
  }
  const find = (id) => comments.find((comment) => comment.id === id);
  const OLD = "This comment has changed. Read it, then try again.";
  /** Returns an error, or null when it is done. */
  function apply(action) {
    switch (action.type) {
      case "add-comment": {
        const { item, place, element, text, severity, source } = action;
        count += 1;
        const comment = {
          ...{ id: `comment-${count}`, number: count, item, place, element },
          ...{ text, severity, by: REVIEWER, at: Date.now(), isSent: false },
          ...{ replies: [], addressed: null, isResolved: false },
          isAboutOldCode: source !== (last?.items[item]?.source ?? null),
        };
        comments.push(comment);
        touch(comment);
        return null;
      }
      case "reply": {
        const comment = find(action.comment);
        comment.replies.push({
          ...{ id: `reply-${changes}`, by: REVIEWER, at: Date.now() },
          text: action.text,
        });
        comment.addressed = null;
        touch(comment);
        return null;
      }
      case "edit-comment":
      case "delete-comment":
      case "resolve-comment": {
        const comment = find(action.comment);
        if (!comment || comment.version !== action.version) return OLD;
        if (action.type === "delete-comment")
          comments.splice(comments.indexOf(comment), 1);
        else if (action.type === "resolve-comment") {
          comment.isResolved = action.isResolved;
          if (!action.isResolved) comment.addressed = null;
        } else {
          comment.text = action.text;
          comment.severity = action.severity;
          comment.addressed = null;
        }
        touch(comment);
        return null;
      }
      case "send-feedback": {
        const seen = action.comments.map((one) => [find(one.comment), one]);
        if (seen.some(([known, { version }]) => known?.version !== version))
          return OLD;
        for (const [comment] of seen) comment.isSent = true;
        changes += 1;
        return null;
      }
      default:
        return undefined;
    }
  }

  await page.route(ADDRESS, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const known = url.searchParams.get("revision");
    url.search = "";
    if (request.method() === "GET") {
      const response = await route.fetch({ url: url.href });
      const state = withComments(await response.json());
      if (String(state.revision) === known)
        return route.fulfill({ status: 204 });
      return route.fulfill({ json: state });
    }
    const action = request.postDataJSON();
    const error = apply(action);
    if (error === undefined) {
      const response = await route.fetch();
      const body = await response.json();
      return route.fulfill({
        status: response.status(),
        json: body.state ? { ...body, state: withComments(body.state) } : body,
      });
    }
    let state = await (await page.context().request.get(url.href)).json();
    if (error === null && action.changes?.length > 0) {
      const { origin } = url;
      const response = await page.context().request.post(url.href, {
        headers: { origin },
        data: { type: "send-changes", changes: action.changes },
      });
      ({ state } = await response.json());
    }
    return route.fulfill({
      json: {
        ...(error === null ? { ok: true } : { ok: false, error }),
        state: withComments(state),
      },
    });
  });

  const byNumber = (number) =>
    comments.find((comment) => comment.number === number);
  return {
    comments,
    /** What an agent does through MCP. */
    agent: {
      connect() {
        hasAgent = true;
        changes += 1;
      },
      reply(number, text) {
        const comment = byNumber(number);
        const id = `reply-${changes}`;
        comment.replies.push({ id, by: AGENT, text, at: Date.now() });
        touch(comment);
      },
      address(number, text) {
        const comment = byNumber(number);
        comment.addressed = { by: AGENT.name, text, at: Date.now() };
        touch(comment);
      },
      add(item, text, severity = "suggestion") {
        count += 1;
        const comment = {
          ...{ id: `comment-${count}`, number: count, item, place: null },
          ...{ element: null, text, severity, by: AGENT, at: Date.now() },
          ...{ isSent: true, replies: [], addressed: null },
          ...{ isResolved: false, isAboutOldCode: false },
        };
        comments.push(comment);
        touch(comment);
      },
    },
  };
}

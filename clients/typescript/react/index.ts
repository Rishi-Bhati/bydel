import {
  createElement as h,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  Bydel,
  Channel,
  ProjectConfig,
  PromptState,
  SubscribeResult,
  Topic,
} from "../src/index.js";

export type PromptView = "prompt" | "check_email" | "done" | "queued" | "closed";

export interface BydelPromptTexts {
  promptHeading: string;
  promptBody: string;
  subscribeButton: string;
  checkEmailHeading: string;
  checkEmailBody: string;
  doneHeading: string;
  doneBody: string;
  queuedHeading: string;
  queuedBody: string;
  laterButton: string;
  neverButton: string;
  closeButton: string;
  emailLabel: string;
  nameLabel: string;
  channelLabel: string;
  topicsLabel: string;
}

export interface BydelPromptRenderProps {
  view: PromptView;
  state: PromptState;
  config: ProjectConfig | null;
  texts: BydelPromptTexts;
  email: string;
  setEmail: (email: string) => void;
  name: string;
  setName: (name: string) => void;
  channel: string | undefined;
  setChannel: (channel: string) => void;
  channels: Channel[];
  selectedTopics: string[];
  toggleTopic: (topicId: string) => void;
  topics: Topic[];
  submitting: boolean;
  error: string | null;
  challengeUrl: string | null;
  submit: (e?: FormEvent) => Promise<SubscribeResult | undefined>;
  later: () => void;
  never: () => void;
  dismiss: () => void;
}

export interface BydelPromptProps {
  client: Bydel;
  goodMoment?: boolean;
  open?: boolean;
  autoRecordShown?: boolean;
  showName?: boolean;
  showChannels?: boolean;
  showTopics?: boolean;
  texts?: Partial<BydelPromptTexts>;
  className?: string;
  style?: CSSProperties;
  onStateChange?: (state: PromptState) => void;
  onSubscribe?: (result: SubscribeResult) => void;
  onLater?: () => void;
  onNever?: () => void;
  onDismiss?: () => void;
  children?: (props: BydelPromptRenderProps) => ReactNode;
}

function resolveTexts(
  config: ProjectConfig | null,
  overrides?: Partial<BydelPromptTexts>,
): BydelPromptTexts {
  const t = config?.texts ?? {};
  return {
    promptHeading: overrides?.promptHeading ?? t.prompt_heading ?? "Stay up to date",
    promptBody: overrides?.promptBody ?? t.prompt_body ?? "Get release notes and occasional news.",
    subscribeButton: overrides?.subscribeButton ?? t.subscribe_button ?? "Subscribe",
    checkEmailHeading: overrides?.checkEmailHeading ?? t.check_email_heading ?? "Check your inbox",
    checkEmailBody:
      overrides?.checkEmailBody ?? t.check_email_body ?? "Click the confirmation link we just sent you.",
    doneHeading: overrides?.doneHeading ?? t.done_heading ?? "You're subscribed",
    doneBody: overrides?.doneBody ?? t.done_body ?? "Thanks for signing up.",
    queuedHeading: overrides?.queuedHeading ?? "Saved for retry",
    queuedBody:
      overrides?.queuedBody ?? "You appear to be offline. We'll submit your subscription automatically.",
    laterButton: overrides?.laterButton ?? "Maybe later",
    neverButton: overrides?.neverButton ?? "Don't ask again",
    closeButton: overrides?.closeButton ?? "Close",
    emailLabel: overrides?.emailLabel ?? "Email address",
    nameLabel: overrides?.nameLabel ?? "Name (optional)",
    channelLabel: overrides?.channelLabel ?? "Channel",
    topicsLabel: overrides?.topicsLabel ?? "Topics",
  };
}

function errorMessage(error: string): string {
  switch (error) {
    case "invalid_email":
      return "Please enter a valid email address.";
    case "disposable_email":
      return "Please use a permanent email address rather than a disposable one.";
    case "signup_closed":
      return "Signups are currently closed for this project.";
    case "challenge_required":
      return "Verification is required in your browser to finish subscribing.";
    case "origin_not_allowed":
      return "This origin is not allowed to subscribe.";
    case "invalid_channel":
      return "Please choose a valid channel.";
    case "invalid_topics":
      return "Please choose valid topics.";
    default:
      return "Could not subscribe right now. Please try again.";
  }
}

/** Optional accessible, keyboard-usable (or headless) prompt component for React. */
export function BydelPrompt(props: BydelPromptProps): ReactNode {
  const {
    client,
    goodMoment = true,
    open,
    autoRecordShown = true,
    showName = false,
    showChannels = true,
    showTopics = true,
    className,
    style,
    onStateChange,
    onSubscribe,
    onLater,
    onNever,
    onDismiss,
    children,
  } = props;

  const cfg = client.config();
  const channels = cfg?.channels ?? [];
  const topics = cfg?.topics ?? [];
  const texts = resolveTexts(cfg, props.texts);
  const shouldOpen = open ?? client.prompt.shouldAsk({ goodMoment });

  const [view, setView] = useState<PromptView>(shouldOpen ? "prompt" : "closed");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [channel, setChannel] = useState<string | undefined>(
    () => channels.find((c) => c.default)?.id ?? channels[0]?.id,
  );
  const [selectedTopics, setSelectedTopics] = useState<string[]>(() => topics.map((t) => t.id));
  const topicsInitializedRef = useRef(topics.length > 0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [challengeUrl, setChallengeUrl] = useState<string | null>(null);

  const shownRef = useRef(false);
  const headingId = useId();
  const descId = useId();
  const emailId = useId();
  const nameId = useId();
  const errorId = useId();

  useEffect(() => {
    if (!channel && channels.length > 0) {
      setChannel(channels.find((c) => c.default)?.id ?? channels[0]?.id);
    }
    if (!topicsInitializedRef.current && topics.length > 0) {
      topicsInitializedRef.current = true;
      setSelectedTopics(topics.map((t) => t.id));
    }
  }, [channel, channels, topics]);

  useEffect(() => {
    if (shouldOpen && view === "closed") {
      setView("prompt");
    } else if (open === false && view === "prompt") {
      setView("closed");
    }
  }, [shouldOpen, open, view]);

  useEffect(() => {
    if (view === "prompt" && autoRecordShown && !shownRef.current && client.prompt.shouldAsk({ goodMoment })) {
      shownRef.current = true;
      client.prompt.shown();
    }
  }, [view, autoRecordShown, client, goodMoment]);

  if (view === "closed") return null;

  const toggleTopic = (topicId: string) => {
    setSelectedTopics((prev) =>
      prev.includes(topicId) ? prev.filter((id) => id !== topicId) : [...prev, topicId],
    );
  };

  const dismiss = () => {
    setView("closed");
    onDismiss?.();
  };

  const later = () => {
    client.prompt.later();
    setView("closed");
    onLater?.();
    onStateChange?.(client.state());
  };

  const never = () => {
    client.prompt.never();
    setView("closed");
    onNever?.();
    onStateChange?.(client.state());
  };

  const submit = async (e?: FormEvent): Promise<SubscribeResult | undefined> => {
    e?.preventDefault();
    if (submitting) return undefined;
    setSubmitting(true);
    setError(null);
    setChallengeUrl(null);
    try {
      const result = await client.prompt.subscribe({
        email,
        ...(showName && name.trim() ? { name: name.trim() } : {}),
        ...(showChannels && channel ? { channel } : {}),
        ...(showTopics && topics.length > 0 ? { topics: selectedTopics } : {}),
      });
      onSubscribe?.(result);
      onStateChange?.(client.state());
      if (result.ok) {
        setView(result.next);
      } else {
        setError(result.error);
        if (result.challengeUrl) setChallengeUrl(result.challengeUrl);
      }
      return result;
    } finally {
      setSubmitting(false);
    }
  };

  const renderProps: BydelPromptRenderProps = {
    view,
    state: client.state(),
    config: cfg,
    texts,
    email,
    setEmail,
    name,
    setName,
    channel,
    setChannel,
    channels,
    selectedTopics,
    toggleTopic,
    topics,
    submitting,
    error,
    challengeUrl,
    submit,
    later,
    never,
    dismiss,
  };

  if (children) {
    return children(renderProps);
  }

  const accent = cfg?.project?.brand?.accent ?? "var(--bydel-accent, #3a5aff)";
  const cardStyle: CSSProperties = {
    background: "var(--bydel-bg, #ffffff)",
    color: "var(--bydel-fg, #111827)",
    border: "1px solid var(--bydel-border, #d1d5db)",
    borderRadius: "var(--bydel-radius, 8px)",
    padding: "16px",
    maxWidth: "420px",
    fontFamily: "var(--bydel-font, system-ui, -apple-system, sans-serif)",
    lineHeight: 1.45,
    ...style,
  };

  const inputStyle: CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    padding: "8px 10px",
    border: "1px solid var(--bydel-border, #d1d5db)",
    borderRadius: "6px",
    fontSize: "14px",
    background: "inherit",
    color: "inherit",
  };

  const primaryBtnStyle: CSSProperties = {
    background: accent,
    color: "#ffffff",
    border: "none",
    borderRadius: "6px",
    padding: "8px 14px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: submitting ? "wait" : "pointer",
    opacity: submitting ? 0.7 : 1,
  };

  const ghostBtnStyle: CSSProperties = {
    background: "transparent",
    color: "var(--bydel-muted, #4b5563)",
    border: "none",
    padding: "6px 8px",
    fontSize: "13px",
    cursor: "pointer",
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (view === "prompt") later();
      else dismiss();
    }
  };

  if (view === "check_email" || view === "done" || view === "queued") {
    const title =
      view === "done"
        ? texts.doneHeading
        : view === "queued"
          ? texts.queuedHeading
          : texts.checkEmailHeading;
    const body =
      view === "done"
        ? texts.doneBody
        : view === "queued"
          ? texts.queuedBody
          : texts.checkEmailBody;

    return h(
      "section",
      {
        role: "status",
        "aria-live": "polite",
        "aria-labelledby": headingId,
        "data-bydel-prompt": view,
        className,
        style: cardStyle,
        onKeyDown: handleKeyDown,
      },
      h("h2", { id: headingId, style: { margin: "0 0 6px", fontSize: "16px" } }, title),
      h("p", { style: { margin: "0 0 12px", fontSize: "14px" } }, body),
      h(
        "button",
        { type: "button", onClick: dismiss, style: ghostBtnStyle },
        texts.closeButton,
      ),
    );
  }

  return h(
    "section",
    {
      role: "region",
      "aria-labelledby": headingId,
      "aria-describedby": descId,
      "data-bydel-prompt": "prompt",
      className,
      style: cardStyle,
      onKeyDown: handleKeyDown,
    },
    h("h2", { id: headingId, style: { margin: "0 0 6px", fontSize: "16px" } }, texts.promptHeading),
    h("p", { id: descId, style: { margin: "0 0 12px", fontSize: "14px" } }, texts.promptBody),
    h(
      "form",
      { onSubmit: submit, noValidate: false },
      h(
        "div",
        { style: { marginBottom: "10px" } },
        h(
          "label",
          { htmlFor: emailId, style: { display: "block", fontSize: "13px", marginBottom: "4px" } },
          texts.emailLabel,
        ),
        h("input", {
          id: emailId,
          type: "email",
          required: true,
          autoComplete: "email",
          placeholder: "you@example.com",
          value: email,
          disabled: submitting,
          "aria-invalid": error ? "true" : undefined,
          "aria-describedby": error ? errorId : undefined,
          style: inputStyle,
          onChange: (e: ChangeEvent<HTMLInputElement>) => setEmail(e.target.value),
        }),
      ),
      showName
        ? h(
            "div",
            { style: { marginBottom: "10px" } },
            h(
              "label",
              { htmlFor: nameId, style: { display: "block", fontSize: "13px", marginBottom: "4px" } },
              texts.nameLabel,
            ),
            h("input", {
              id: nameId,
              type: "text",
              autoComplete: "name",
              value: name,
              disabled: submitting,
              style: inputStyle,
              onChange: (e: ChangeEvent<HTMLInputElement>) => setName(e.target.value),
            }),
          )
        : null,
      showChannels && channels.length > 1
        ? h(
            "fieldset",
            { style: { border: "none", padding: 0, margin: "0 0 10px" } },
            h("legend", { style: { fontSize: "13px", marginBottom: "4px" } }, texts.channelLabel),
            ...channels.map((ch) =>
              h(
                "label",
                {
                  key: ch.id,
                  style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", marginBottom: "2px" },
                },
                h("input", {
                  type: "radio",
                  name: `${emailId}-channel`,
                  value: ch.id,
                  checked: channel === ch.id,
                  disabled: submitting,
                  onChange: () => setChannel(ch.id),
                }),
                ch.label,
              ),
            ),
          )
        : null,
      showTopics && topics.length > 0
        ? h(
            "fieldset",
            { style: { border: "none", padding: 0, margin: "0 0 10px" } },
            h("legend", { style: { fontSize: "13px", marginBottom: "4px" } }, texts.topicsLabel),
            ...topics.map((tp) =>
              h(
                "label",
                {
                  key: tp.id,
                  style: { display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", marginBottom: "2px" },
                },
                h("input", {
                  type: "checkbox",
                  value: tp.id,
                  checked: selectedTopics.includes(tp.id),
                  disabled: submitting,
                  onChange: () => toggleTopic(tp.id),
                }),
                tp.label,
              ),
            ),
          )
        : null,
      error
        ? h(
            "div",
            {
              id: errorId,
              role: "alert",
              "aria-live": "polite",
              style: { color: "var(--bydel-error, #b91c1c)", fontSize: "13px", marginBottom: "10px" },
            },
            errorMessage(error),
            challengeUrl
              ? h(
                  "div",
                  { style: { marginTop: "4px" } },
                  h(
                    "a",
                    {
                      href: challengeUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      style: { color: accent, textDecoration: "underline" },
                    },
                    "Complete verification in browser",
                  ),
                )
              : null,
          )
        : null,
      h(
        "div",
        { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", marginTop: "12px" } },
        h(
          "button",
          { type: "submit", disabled: submitting, "aria-busy": submitting || undefined, style: primaryBtnStyle },
          texts.subscribeButton,
        ),
        h(
          "button",
          { type: "button", disabled: submitting, onClick: later, style: ghostBtnStyle },
          texts.laterButton,
        ),
        h(
          "button",
          { type: "button", disabled: submitting, onClick: never, style: ghostBtnStyle },
          texts.neverButton,
        ),
      ),
    ),
  );
}

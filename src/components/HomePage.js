import { ArrowRight, History, UploadCloud } from "lucide-react";

function greetingForHour(hour) {
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function AgentCard({ agent, sessionCount, onOpen, onRunAction }) {
  const Icon = agent.Icon;
  const topAction = agent.greeting?.capabilities?.[0];
  const TopIcon = topAction?.Icon;

  return (
    <section
      className="kp-home-card"
      style={{
        "--card-accent": agent.color,
        "--card-dark": agent.accentDark,
        "--card-soft": agent.accentSoft,
        "--card-border": agent.accentBorder,
      }}
      aria-label={agent.name}
    >
      <header className="kp-home-card-head">
        <span className="kp-home-card-icon" aria-hidden="true">
          <Icon size={20} strokeWidth={1.8} />
        </span>
      </header>

      <h2 className="kp-home-card-name">{agent.name}</h2>
      <p className="kp-home-card-sub">{agent.subtitle}</p>

      {topAction && (
        <button
          type="button"
          className="kp-home-card-primary"
          title="You'll be asked for the file, then it runs"
          onClick={() => onRunAction(agent.key, topAction.prompt)}
        >
          <span className="kp-home-card-primary-icon" aria-hidden="true">
            {TopIcon && <TopIcon size={16} strokeWidth={2} />}
          </span>
          <span className="kp-home-card-primary-text">
            <span className="kp-home-card-primary-label">{topAction.label}</span>
            <span className="kp-home-card-primary-desc">{topAction.desc}</span>
          </span>
          <UploadCloud size={16} strokeWidth={2} className="kp-home-card-primary-go" aria-hidden="true" />
        </button>
      )}

      <footer className="kp-home-card-foot">
        <span className="kp-home-card-sessions">
          <History size={12} strokeWidth={2} aria-hidden="true" />
          {sessionCount > 0 ? `${sessionCount} recent session${sessionCount === 1 ? "" : "s"}` : "No sessions yet"}
        </span>
        <button
          type="button"
          className="kp-home-card-open"
          aria-label={`Open ${agent.name}`}
          onClick={() => onOpen(agent.key)}
        >
          Open
          <ArrowRight size={14} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </footer>
    </section>
  );
}

export function HomePage({ agents, sessionCounts = {}, onOpenAgent, onRunAction }) {
  const greeting = greetingForHour(new Date().getHours());

  return (
    <main className="kp-home" aria-label="CMAT Studio home">
      <div className="kp-home-stage">
        <header className="kp-home-hero">
          <span className="kp-home-eyebrow">{greeting}</span>
          <h1 className="kp-home-title">Welcome to CMAT Studio</h1>
          <p className="kp-home-lede">
            RFP proposal intelligence for Kaiser Permanente. Run an agent's top task with your file, or open the agent
            to ask anything.
          </p>
        </header>

        <div className="kp-home-grid">
          {agents.map((agent) => (
            <AgentCard
              key={agent.key}
              agent={agent}
              sessionCount={sessionCounts[agent.key] ?? 0}
              onOpen={onOpenAgent}
              onRunAction={onRunAction}
            />
          ))}
        </div>

        <p className="kp-home-tip">Switch agents anytime from the sidebar. Select the CMAT Studio logo to return here.</p>
      </div>
    </main>
  );
}

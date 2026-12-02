import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CheckCircle2, ChevronRight, Share, Star, UserRound } from "lucide-react";

export const Route = createFileRoute("/coaches/profile")({
  component: PublicCoachProfile,
  head: () => ({
    meta: [
      { title: "Maya Chen — Figure Skating Coach | Gradus" },
      { name: "description", content: "Explore Maya Chen's skating plans on Gradus." },
    ],
  }),
});

const plans = [
  { title: "Edge Control Foundations", category: "Basic Skills", price: "$24.99", rating: 24, type: "plan" as const },
  { title: "Spiral Sequence Basics", category: "Basic Skills – Pre-Juvenile", price: "$14.99", badge: "New", type: "plan" as const },
  { title: "Build a Consistent Axel", category: "Intermediate", price: "$34.99", rating: 17, badge: "With Renata Pruitt", type: "program" as const },
  { title: "Off-Ice Jump Strength", category: "Strength & Conditioning · All levels", price: "$19.99", badge: "New", type: "plan" as const, strength: true },
];

function PublicCoachProfile() {
  const [filter, setFilter] = useState<"basic" | "all">("all");
  const visiblePlans = filter === "basic" ? plans.filter((plan) => plan.category.startsWith("Basic Skills")) : plans;

  async function shareProfile() {
    if (navigator.share) await navigator.share({ title: "Maya Chen on Gradus", url: window.location.href });
    else if (navigator.clipboard) await navigator.clipboard.writeText(window.location.href);
  }

  return (
    <main className="coach-public">
      <div className="coach-public__frame">
        <header className="coach-public__toolbar">
          <Link to="/" className="coach-public__close">Close</Link>
          <button className="coach-public__share" aria-label="Share profile" onClick={() => void shareProfile()}><Share size={22} strokeWidth={2.5} /></button>
        </header>
        <section className="coach-public__intro">
          <div className="coach-public__avatar" aria-label="Coach profile placeholder"><UserRound size={74} strokeWidth={1.4} /></div>
          <h1><span>Maya Chen</span></h1>
          <p className="coach-public__location">Portland, OR · on Gradus since 2022</p>
          <div className="coach-public__tags">
            <span className="coach-public__verified"><CheckCircle2 size={19} /> Verified</span>
            <span>Figure Skating</span>
            <span>Strength &amp; Conditioning</span>
          </div>
          <p className="coach-public__bio">Former national competitor helping skaters build strong fundamentals, confident jumps and training habits that last.</p>
          <button className="coach-public__rating" type="button" aria-label="Read 41 reviews">
            <span className="coach-public__stars">{[1, 2, 3, 4, 5].map((star) => <Star key={star} size={27} fill="currentColor" />)}</span>
            <strong>4.8</strong><span>41 reviews</span><ChevronRight className="coach-public__rating-arrow" size={24} />
          </button>
        </section>
        <section className="coach-public__plans">
          <p className="coach-public__eyebrow">Plans</p>
          <div className="coach-public__filters" role="group" aria-label="Filter plans">
            <button onClick={() => setFilter("basic")} aria-pressed={filter === "basic"}>Basic Skills</button>
            <button onClick={() => setFilter("all")} aria-pressed={filter === "all"}>All plans</button>
          </div>
          <div className="coach-public__list">
            {visiblePlans.map((plan) => <article className="coach-plan" key={plan.title}>
              <div className={`coach-plan__art${plan.strength ? " coach-plan__art--strength" : ""}`}>
                <div className="coach-plan__badges"><span>{plan.type === "program" ? "Program · 6 lessons" : "Plan"}</span>{plan.badge ? <span>{plan.badge}</span> : null}</div>
                <svg className="coach-plan__illustration" viewBox="0 0 420 130" preserveAspectRatio="none" aria-hidden="true">
                  {plan.strength ? <g className="coach-plan__bars"><path d="M90 22v82M150 12v92M210 18v86M270 8v96M330 20v84" /></g> : <g className="coach-plan__loops"><ellipse cx="137" cy="56" rx="78" ry="35" /><ellipse cx="283" cy="56" rx="78" ry="35" /></g>}
                  <path className="coach-plan__line" d="M0 105 C90 83 155 112 235 100 S355 77 420 87" />
                </svg>
              </div>
              <div className="coach-plan__info">
                <h2>{plan.title}</h2><p>{plan.category}</p>
                <div className="coach-plan__meta">{plan.rating ? <span className="coach-plan__mini-stars">★★★★★ <span>({plan.rating})</span></span> : <span /> }<strong>{plan.price}</strong></div>
              </div>
            </article>)}
          </div>
        </section>
      </div>
      <style>{styles}</style>
    </main>
  );
}

const styles = `
.coach-public{min-height:100dvh;color:#132c50;background:linear-gradient(180deg,#cde5f2 0%,#d8edf0 58%,#edf2d8 100%);font-family:var(--font-sans),sans-serif;padding:20px 16px 72px;position:relative;overflow:hidden}
.coach-public:before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(to bottom,transparent 0,transparent 44px,rgba(45,84,111,.09) 45px,transparent 47px);pointer-events:none}
.coach-public__frame{position:relative;max-width:672px;margin:0 auto}.coach-public__toolbar{height:58px;display:flex;align-items:center;justify-content:space-between;margin:0 0 34px}
.coach-public__close,.coach-public__share{height:56px;border:1px solid rgba(35,69,93,.12);background:rgba(245,251,250,.74);border-radius:999px;color:#132c50;display:grid;place-items:center;box-shadow:0 1px 2px #38536a12}.coach-public__close{padding:0 26px;text-decoration:none;font-size:18px}.coach-public__share{width:56px;cursor:pointer}
.coach-public__intro{position:relative}.coach-public__intro h1{font:700 clamp(44px,7vw,72px)/.98 var(--font-display),Georgia,serif;letter-spacing:-.035em;margin:0}.coach-public__intro h1 span{background:linear-gradient(transparent 73%,#c8e51d 73%)}.coach-public__location{font-size:18px;color:#4e6078;margin:8px 0 24px}
.coach-public__avatar{float:right;width:96px;height:96px;border-radius:50%;display:grid;place-items:center;color:#91a9ba;background:#b7cfda;margin:0 0 12px 20px}.coach-public__tags{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 22px}.coach-public__tags span{border-radius:999px;padding:8px 14px;background:rgba(166,198,216,.48);font-weight:700;font-size:15px}.coach-public__tags .coach-public__verified{display:flex;align-items:center;gap:6px;background:transparent;border:1.5px solid #657617;color:#566911}.coach-public__bio{clear:both;font-size:19px;line-height:1.5;max-width:750px;margin:0 0 24px}
.coach-public__rating{width:100%;height:82px;padding:0 22px;border:0;border-radius:28px;background:rgba(249,252,249,.76);display:flex;align-items:center;gap:10px;color:#132c50;cursor:pointer;text-align:left}.coach-public__stars{display:flex;gap:5px;margin-right:4px}.coach-public__rating strong{font:700 32px var(--font-display),Georgia,serif}.coach-public__rating>span:not(.coach-public__stars){color:#4e6078;font-size:16px}.coach-public__rating-arrow{margin-left:auto}
.coach-public__plans{margin-top:32px}.coach-public__eyebrow{font-size:12px;letter-spacing:.16em;text-transform:uppercase;font-weight:800;color:#506078;margin:0 0 14px}.coach-public__filters{display:flex;gap:10px;margin-bottom:16px}.coach-public__filters button{border:1.5px solid #9cb1be;background:transparent;color:#1c3556;padding:10px 18px;border-radius:999px;font:inherit;font-size:16px;cursor:pointer}.coach-public__filters button[aria-pressed="true"]{border-color:#6f8214;background:#c8e51d;font-weight:700}.coach-public__list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.coach-plan{border-radius:28px;overflow:hidden;background:rgba(249,251,247,.78);box-shadow:0 12px 32px rgba(54,83,85,.08)}.coach-plan__art{height:132px;position:relative;background:linear-gradient(130deg,#dceef5,#cce4ef)}.coach-plan__art--strength{background:linear-gradient(130deg,#ebf0d2,#dce8c6)}.coach-plan__badges{position:absolute;top:12px;left:14px;z-index:1;display:flex;gap:7px}.coach-plan__badges span{border-radius:999px;background:white;padding:5px 11px;font-size:13px;font-weight:700;white-space:nowrap}.coach-plan__illustration{position:absolute;inset:0;width:100%;height:100%}.coach-plan__loops{fill:none;stroke:#819cb0;stroke-width:2.5}.coach-plan__bars{fill:none;stroke:#9aa696;stroke-width:2.5;stroke-linecap:round}.coach-plan__line{fill:none;stroke:#c8e51d;stroke-width:7}.coach-plan__info{padding:16px 18px 14px}.coach-plan__info h2{font:700 26px/1.08 var(--font-display),Georgia,serif;margin:0 0 5px}.coach-plan__info p{margin:0;color:#506078;font-size:15px}.coach-plan__meta{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px}.coach-plan__meta strong{font:700 31px var(--font-display),Georgia,serif;white-space:nowrap}.coach-plan__mini-stars{font-size:17px;letter-spacing:1px}.coach-plan__mini-stars span{font:14px var(--font-sans),sans-serif;color:#506078;letter-spacing:0}
@media(max-width:640px){.coach-public{padding:20px 20px 64px}.coach-public__toolbar{margin-bottom:30px}.coach-public__avatar{width:76px;height:76px}.coach-public__avatar svg{width:58px}.coach-public__intro h1{font-size:48px}.coach-public__location{font-size:16px;margin-bottom:22px}.coach-public__tags{gap:7px;margin-bottom:20px}.coach-public__tags span{font-size:14px;padding:7px 12px}.coach-public__bio{font-size:17px;line-height:1.52;margin-bottom:22px}.coach-public__rating{height:76px;border-radius:26px;padding:0 16px;gap:8px}.coach-public__stars{gap:3px}.coach-public__stars svg{width:23px}.coach-public__rating strong{font-size:29px}.coach-public__rating>span:not(.coach-public__stars){font-size:15px}.coach-public__plans{margin-top:30px}.coach-public__list{grid-template-columns:1fr;gap:14px}.coach-plan__art{height:122px}.coach-plan__info{padding:16px 18px 14px}.coach-plan__info h2{font-size:25px}.coach-plan__meta strong{font-size:30px}}
@media(min-width:641px){.coach-public__intro{padding:0 8px}.coach-public__plans{padding:0 8px}.coach-public__toolbar{margin-left:8px;margin-right:8px}.coach-public__rating{max-width:760px}.coach-public__list{grid-template-columns:1fr}}
`;

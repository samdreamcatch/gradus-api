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
  {
    title: "Edge Control Foundations",
    category: "Basic Skills",
    price: "$24.99",
    rating: 24,
    type: "plan" as const,
  },
  {
    title: "Spiral Sequence Basics",
    category: "Basic Skills – Pre-Juvenile",
    price: "$14.99",
    badge: "New",
    type: "plan" as const,
  },
  {
    title: "Build a Consistent Axel",
    category: "Intermediate",
    price: "$34.99",
    rating: 17,
    badge: "With Renata Pruitt",
    type: "program" as const,
  },
  {
    title: "Off-Ice Jump Strength",
    category: "Strength & Conditioning · All levels",
    price: "$19.99",
    badge: "New",
    type: "plan" as const,
    strength: true,
  },
];

function PublicCoachProfile() {
  const [filter, setFilter] = useState<"basic" | "all">("all");
  const visiblePlans =
    filter === "basic" ? plans.filter((plan) => plan.category.startsWith("Basic Skills")) : plans;

  async function shareProfile() {
    if (navigator.share) {
      await navigator.share({ title: "Maya Chen on Gradus", url: window.location.href });
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(window.location.href);
    }
  }

  return (
    <main className="relative min-h-dvh overflow-hidden bg-[linear-gradient(180deg,#cde5f2_0%,#d8edf0_58%,#edf2d8_100%)] px-5 pb-16 pt-5 text-[#132c50] before:absolute before:inset-0 before:bg-[repeating-linear-gradient(to_bottom,transparent_0,transparent_44px,rgba(45,84,111,0.09)_45px,transparent_47px)] before:content-['']">
      <div className="relative mx-auto max-w-2xl">
        <header className="mb-[30px] flex h-14 items-center justify-between sm:mb-[34px] sm:mx-2">
          <Link
            to="/"
            className="grid h-14 place-items-center rounded-full border border-[#23455d]/10 bg-[#f5fbfa]/75 px-6 text-lg text-[#132c50] shadow-sm"
          >
            Close
          </Link>
          <button
            className="grid size-14 cursor-pointer place-items-center rounded-full border border-[#23455d]/10 bg-[#f5fbfa]/75 text-[#132c50] shadow-sm"
            aria-label="Share profile"
            onClick={() => void shareProfile()}
          >
            <Share size={22} strokeWidth={2.5} />
          </button>
        </header>

        <section className="relative sm:px-2">
          <div
            className="float-right ml-5 grid size-[76px] place-items-center rounded-full bg-[#b7cfda] text-[#91a9ba] sm:size-24"
            aria-label="Coach profile placeholder"
          >
            <UserRound className="size-[58px] sm:size-[74px]" strokeWidth={1.4} />
          </div>
          <h1 className="m-0 font-display text-[48px] font-bold leading-[.98] tracking-[-.035em] sm:text-[clamp(44px,7vw,72px)]">
            <span className="bg-[linear-gradient(transparent_73%,#c8e51d_73%)]">Maya Chen</span>
          </h1>
          <p className="mb-[22px] mt-2 text-base text-[#4e6078] sm:mb-6 sm:text-lg">
            Portland, OR · on Gradus since 2022
          </p>
          <div className="mb-5 flex flex-wrap gap-[7px] sm:mb-[22px] sm:gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border-[1.5px] border-[#657617] px-3 py-[7px] text-sm font-bold text-[#566911] sm:px-[14px] sm:py-2 sm:text-[15px]">
              <CheckCircle2 size={19} /> Verified
            </span>
            <span className="rounded-full bg-[#a6c6d8]/50 px-3 py-[7px] text-sm font-bold sm:px-[14px] sm:py-2 sm:text-[15px]">
              Figure Skating
            </span>
            <span className="rounded-full bg-[#a6c6d8]/50 px-3 py-[7px] text-sm font-bold sm:px-[14px] sm:py-2 sm:text-[15px]">
              Strength &amp; Conditioning
            </span>
          </div>
          <p className="clear-both mb-[22px] max-w-[750px] text-[17px] leading-[1.52] sm:mb-6 sm:text-[19px] sm:leading-relaxed">
            Former national competitor helping skaters build strong fundamentals, confident jumps and
            training habits that last.
          </p>
          <button
            className="flex h-[76px] w-full cursor-pointer items-center gap-2 rounded-[26px] border-0 bg-[#f9fcf9]/75 px-4 text-left text-[#132c50] sm:h-[82px] sm:gap-[10px] sm:rounded-[28px] sm:px-[22px]"
            type="button"
            aria-label="Read 41 reviews"
          >
            <span className="mr-1 flex gap-[3px] sm:gap-[5px]">
              {[1, 2, 3, 4, 5].map((star) => (
                <Star key={star} className="size-[23px] sm:size-[27px]" fill="currentColor" />
              ))}
            </span>
            <strong className="font-display text-[29px] font-bold sm:text-[32px]">4.8</strong>
            <span className="text-[15px] text-[#4e6078] sm:text-base">41 reviews</span>
            <ChevronRight className="ml-auto size-6" />
          </button>
        </section>

        <section className="mt-[30px] sm:mt-8 sm:px-2">
          <p className="mb-[14px] text-xs font-extrabold uppercase tracking-[.16em] text-[#506078]">
            Plans
          </p>
          <div className="mb-4 flex gap-2.5">
            <button
              onClick={() => setFilter("basic")}
              aria-pressed={filter === "basic"}
              className={`cursor-pointer rounded-full border-[1.5px] px-[18px] py-2.5 text-base text-[#1c3556] ${filter === "basic" ? "border-[#6f8214] bg-[#c8e51d] font-bold" : "border-[#9cb1be] bg-transparent"}`}
            >
              Basic Skills
            </button>
            <button
              onClick={() => setFilter("all")}
              aria-pressed={filter === "all"}
              className={`cursor-pointer rounded-full border-[1.5px] px-[18px] py-2.5 text-base text-[#1c3556] ${filter === "all" ? "border-[#6f8214] bg-[#c8e51d] font-bold" : "border-[#9cb1be] bg-transparent"}`}
            >
              All plans
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:gap-4">
            {visiblePlans.map((plan) => (
              <article
                className="overflow-hidden rounded-[28px] bg-[#f9fbf7]/80 shadow-[0_12px_32px_rgba(54,83,85,0.08)]"
                key={plan.title}
              >
                <div
                  className={`relative h-[122px] sm:h-[132px] ${plan.strength ? "bg-gradient-to-br from-[#ebf0d2] to-[#dce8c6]" : "bg-gradient-to-br from-[#dceef5] to-[#cce4ef]"}`}
                >
                  <div className="absolute left-3.5 top-3 z-10 flex gap-[7px]">
                    <span className="whitespace-nowrap rounded-full bg-white px-[11px] py-[5px] text-[13px] font-bold">
                      {plan.type === "program" ? "Program · 6 lessons" : "Plan"}
                    </span>
                    {plan.badge ? (
                      <span className="whitespace-nowrap rounded-full bg-white px-[11px] py-[5px] text-[13px] font-bold">
                        {plan.badge}
                      </span>
                    ) : null}
                  </div>
                  <svg
                    className="absolute inset-0 size-full"
                    viewBox="0 0 420 130"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    {plan.strength ? (
                      <g fill="none" stroke="#9aa696" strokeLinecap="round" strokeWidth="2.5">
                        <path d="M90 22v82M150 12v92M210 18v86M270 8v96M330 20v84" />
                      </g>
                    ) : (
                      <g fill="none" stroke="#819cb0" strokeWidth="2.5">
                        <ellipse cx="137" cy="56" rx="78" ry="35" />
                        <ellipse cx="283" cy="56" rx="78" ry="35" />
                      </g>
                    )}
                    <path
                      d="M0 105 C90 83 155 112 235 100 S355 77 420 87"
                      fill="none"
                      stroke="#c8e51d"
                      strokeWidth="7"
                    />
                  </svg>
                </div>
                <div className="px-[18px] pb-3.5 pt-4">
                  <h2 className="mb-[5px] font-display text-[25px] font-bold leading-[1.08] sm:text-[26px]">
                    {plan.title}
                  </h2>
                  <p className="m-0 text-[15px] text-[#506078]">{plan.category}</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    {plan.rating ? (
                      <span className="text-[17px] tracking-[1px]">
                        ★★★★★ <span className="text-sm tracking-normal text-[#506078]">({plan.rating})</span>
                      </span>
                    ) : (
                      <span />
                    )}
                    <strong className="whitespace-nowrap font-display text-[30px] font-bold sm:text-[31px]">
                      {plan.price}
                    </strong>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}

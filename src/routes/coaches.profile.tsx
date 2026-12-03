import { useState } from "react";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { z } from "zod";
import { CheckCircle2, Share, Star, UserRound } from "lucide-react";
import { SPORTS } from "@/lib/coach-sports";
import type { MarketplaceCoachDTO, MarketplacePlanDTO } from "@/lib/marketplace-plans.server";
import { getPublicCoachProfile } from "@/lib/public-coach-profile.functions";

const SITE_ORIGIN = "https://gradus.training";

/**
 * A coach's public page, `/coaches/profile?coachId=<id>`: the link the app's coach profile
 * shares and copies. Anyone can open it, signed in or not. Only coaches the marketplace
 * lists have one; any other id is "not found".
 */
export const Route = createFileRoute("/coaches/profile")({
  validateSearch: z.object({ coachId: z.string().optional() }),
  loaderDeps: ({ search }) => ({ coachId: search.coachId }),
  loader: async ({ deps }) => {
    if (!deps.coachId) throw notFound();
    const profile = await getPublicCoachProfile({ data: { coachId: deps.coachId } });
    if (!profile) throw notFound();
    return profile;
  },
  head: ({ loaderData }) => {
    const profile = loaderData as MarketplaceCoachDTO | undefined;
    if (!profile) {
      return {
        meta: [{ title: "Coach not found | Gradus" }, { name: "robots", content: "noindex" }],
      };
    }
    const name = coachName(profile);
    const sports = profile.coach.sports.map(sportName).join(" & ");
    const title = `${name}${sports ? ` — ${sports} Coach` : ""} | Gradus`;
    const description = `Explore ${name}'s training plans on Gradus.`;
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:type", content: "profile" },
        {
          property: "og:url",
          content: `${SITE_ORIGIN}/coaches/profile?coachId=${encodeURIComponent(profile.coach.id)}`,
        },
        { name: "twitter:card", content: "summary" },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
      ],
    };
  },
  component: PublicCoachProfile,
  notFoundComponent: () => (
    <div className="mx-auto max-w-2xl px-4 py-16 text-center">
      <h1 className="font-display text-2xl font-black">Coach not found</h1>
      <p className="mt-2 text-sm text-text-secondary">
        This coach isn't on the Gradus marketplace right now.
      </p>
      <Link to="/" className="mt-6 inline-block text-sm font-bold text-accent-ink underline">
        Go to Gradus
      </Link>
    </div>
  ),
});

function coachName(profile: MarketplaceCoachDTO): string {
  return [profile.coach.firstName, profile.coach.lastName].filter(Boolean).join(" ") || "Coach";
}

function sportName(key: string): string {
  return SPORTS.find((s) => s.key === key)?.label ?? key.replace(/_/g, " ");
}

function levelName(sport: string | null, key: string | null): string | null {
  if (!key) return null;
  const levels = SPORTS.find((s) => s.key === sport)?.levels ?? SPORTS.flatMap((s) => s.levels);
  return levels.find((l) => l.key === key)?.label ?? key.replace(/_/g, " ");
}

/** "Figure Skating · Basic 1 – Basic 4" */
function planCategory(plan: MarketplacePlanDTO): string {
  const from = levelName(plan.sport, plan.selectedLevel);
  const to = levelName(plan.sport, plan.selectedLevelTo);
  const level = from && to && to !== from ? `${from} – ${to}` : from;
  return (
    [plan.sport ? sportName(plan.sport) : null, level].filter(Boolean).join(" · ") || "All levels"
  );
}

function priceLabel(price: number): string {
  return price > 0 ? `$${price.toFixed(2)}` : "Free";
}

/** "New" for a listing made in the last 30 days. */
function isNew(plan: MarketplacePlanDTO): boolean {
  return Date.now() - new Date(plan.createdAt).getTime() < 30 * 24 * 60 * 60 * 1000;
}

function PublicCoachProfile() {
  const profile = Route.useLoaderData();
  const { coach } = profile;
  const name = coachName(profile);
  const [filter, setFilter] = useState<string>("all");
  const visiblePlans =
    filter === "all" ? profile.plans : profile.plans.filter((plan) => plan.sport === filter);
  // Filter chips by the sports their plans are for (a coach may sell outside their own sports).
  const planSports = Array.from(
    new Set(profile.plans.map((plan) => plan.sport).filter((sport): sport is string => !!sport)),
  );
  const since = coach.onboardedAt ? new Date(coach.onboardedAt).getFullYear() : null;
  // The coach's own reviews, as the app's coach profile shows them.
  const reviews = profile.coachRating;
  const filledStars = reviews.count > 0 ? Math.round(reviews.average ?? 0) : 0;

  async function shareProfile() {
    const url = window.location.href;
    try {
      if (navigator.share) {
        await navigator.share({ title: `${name} on Gradus`, url });
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(url);
      }
    } catch {
      // Share sheet dismissed.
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
          {coach.photoUrl ? (
            <img
              src={coach.photoUrl}
              alt={name}
              className="float-right ml-5 size-[76px] rounded-full object-cover sm:size-24"
            />
          ) : (
            <div
              className="float-right ml-5 grid size-[76px] place-items-center rounded-full bg-[#b7cfda] text-[#91a9ba] sm:size-24"
              aria-hidden="true"
            >
              <UserRound className="size-[58px] sm:size-[74px]" strokeWidth={1.4} />
            </div>
          )}
          <h1 className="m-0 font-display text-[48px] font-bold leading-[.98] tracking-[-.035em] sm:text-[clamp(44px,7vw,72px)]">
            <span className="bg-[linear-gradient(transparent_73%,#c8e51d_73%)]">{name}</span>
          </h1>
          {since ? (
            <p className="mb-[22px] mt-2 text-base text-[#4e6078] sm:mb-6 sm:text-lg">
              On Gradus since {since}
            </p>
          ) : (
            <div className="mb-[22px] sm:mb-6" />
          )}
          <div className="clear-both mb-5 flex flex-wrap gap-[7px] sm:mb-[22px] sm:gap-2">
            {coach.verified ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border-[1.5px] border-[#657617] px-3 py-[7px] text-sm font-bold text-[#566911] sm:px-[14px] sm:py-2 sm:text-[15px]">
                <CheckCircle2 size={19} /> Verified
              </span>
            ) : null}
            {coach.sports.map((sport) => (
              <span
                key={sport}
                className="rounded-full bg-[#a6c6d8]/50 px-3 py-[7px] text-sm font-bold sm:px-[14px] sm:py-2 sm:text-[15px]"
              >
                {sportName(sport)}
              </span>
            ))}
          </div>
          <div className="flex h-[76px] w-full items-center gap-2 rounded-[26px] bg-[#f9fcf9]/75 px-4 text-[#132c50] sm:h-[82px] sm:gap-[10px] sm:rounded-[28px] sm:px-[22px]">
            <span className="mr-1 flex gap-[3px] sm:gap-[5px]" aria-hidden="true">
              {[1, 2, 3, 4, 5].map((star) => (
                <Star
                  key={star}
                  className="size-[23px] sm:size-[27px]"
                  fill={star <= filledStars ? "currentColor" : "none"}
                />
              ))}
            </span>
            {reviews.count > 0 && reviews.average !== null ? (
              <>
                <strong className="font-display text-[29px] font-bold sm:text-[32px]">
                  {reviews.average.toFixed(1)}
                </strong>
                <span className="text-[15px] text-[#4e6078] sm:text-base">
                  {reviews.count} {reviews.count === 1 ? "review" : "reviews"}
                </span>
              </>
            ) : (
              <span className="text-[15px] text-[#4e6078] sm:text-base">No reviews yet</span>
            )}
          </div>
        </section>

        <section className="mt-[30px] sm:mt-8 sm:px-2">
          <p className="mb-[14px] text-xs font-extrabold uppercase tracking-[.16em] text-[#506078]">
            Plans
          </p>
          {planSports.length > 1 ? (
            <div className="mb-4 flex flex-wrap gap-2.5">
              {[...planSports, "all"].map((key) => (
                <button
                  key={key}
                  onClick={() => setFilter(key)}
                  aria-pressed={filter === key}
                  className={`cursor-pointer rounded-full border-[1.5px] px-[18px] py-2.5 text-base text-[#1c3556] ${filter === key ? "border-[#6f8214] bg-[#c8e51d] font-bold" : "border-[#9cb1be] bg-transparent"}`}
                >
                  {key === "all" ? "All plans" : sportName(key)}
                </button>
              ))}
            </div>
          ) : null}
          {visiblePlans.length === 0 ? (
            <p className="rounded-[28px] bg-[#f9fbf7]/80 px-[18px] py-6 text-center text-[15px] text-[#506078]">
              No plans on the marketplace yet.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 sm:gap-4">
              {visiblePlans.map((plan) => (
                <PlanCard key={plan.id} plan={plan} />
              ))}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

function PlanCard({ plan }: { plan: MarketplacePlanDTO }) {
  const strength = plan.sport === "strength_conditioning";
  const cover = plan.media?.startsWith("http") ? plan.media : null;
  const filledStars = plan.rating.count > 0 ? Math.round(plan.rating.average ?? 0) : 0;
  const card = (
    <article className="overflow-hidden rounded-[28px] bg-[#f9fbf7]/80 shadow-[0_12px_32px_rgba(54,83,85,0.08)]">
      <div
        className={`relative h-[122px] sm:h-[132px] ${strength ? "bg-gradient-to-br from-[#ebf0d2] to-[#dce8c6]" : "bg-gradient-to-br from-[#dceef5] to-[#cce4ef]"}`}
      >
        <div className="absolute left-3.5 top-3 z-10 flex gap-[7px]">
          <span className="whitespace-nowrap rounded-full bg-white px-[11px] py-[5px] text-[13px] font-bold">
            {plan.productType === "program"
              ? `Program${plan.lessonCount ? ` · ${plan.lessonCount} lessons` : ""}`
              : "Plan"}
          </span>
          {isNew(plan) ? (
            <span className="whitespace-nowrap rounded-full bg-white px-[11px] py-[5px] text-[13px] font-bold">
              New
            </span>
          ) : null}
        </div>
        {cover ? (
          <img src={cover} alt="" className="absolute inset-0 size-full object-cover" />
        ) : (
          <svg
            className="absolute inset-0 size-full"
            viewBox="0 0 420 130"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {strength ? (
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
        )}
      </div>
      <div className="px-[18px] pb-3.5 pt-4">
        <h2 className="mb-[5px] font-display text-[25px] font-bold leading-[1.08] sm:text-[26px]">
          {plan.title}
        </h2>
        <p className="m-0 text-[15px] text-[#506078]">{planCategory(plan)}</p>
        <div className="mt-1 flex items-center justify-between gap-2">
          <span className="flex items-center gap-[2px]" aria-label={`${plan.rating.count} ratings`}>
            {[1, 2, 3, 4, 5].map((star) => (
              <Star
                key={star}
                className="size-4"
                fill={star <= filledStars ? "currentColor" : "none"}
              />
            ))}
            <span className="ml-1 text-sm text-[#506078]">({plan.rating.count})</span>
          </span>
          <strong className="whitespace-nowrap font-display text-[30px] font-bold sm:text-[31px]">
            {priceLabel(plan.price)}
          </strong>
        </div>
      </div>
    </article>
  );
  // Each plan opens its own public page (`/p/<token>`) when it has one.
  return plan.shareToken ? (
    <Link to="/p/$token" params={{ token: plan.shareToken }} className="block">
      {card}
    </Link>
  ) : (
    card
  );
}

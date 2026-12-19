# Player app updates

In Field Ops, open **Admin → App updates**. Check the environment and platform before saving. Both platforms start in **Normal**. Changes apply independently, and administrators can see which settings are saved. The database records the previous and new settings with the responsible administrator.

| Mode | What players below the target see |
| --- | --- |
| Normal | Nothing. Saving Normal clears the target. |
| Recommended | A store link and a choice to continue. A player who chooses Later can continue for that launch. |
| Mandatory | The update screen, a retry action and support. The player must install a qualifying build or wait for the policy to change. |

Choose a version such as `1.0.6`. A blank build includes every build of that version. Setting a build also prompts players on the target version whose build number is lower. A newer version always qualifies. Compare iOS with iOS, Android with Android. Staging and production have separate build numbers.

## Rollout

1. Verify the update on staging. Use a staging phone with a build that includes the update screen. Try Recommended, Later, Mandatory and finally Normal. Return to the app from the background to recheck. Test each platform separately.
2. Keep production at Normal until the store actually offers the target in every supported region and on all supported devices. A TestFlight upload or Android bundle alone does not make a public update available.
3. Start with Recommended. For a required upgrade, verify store availability again before confirming Mandatory. Avoid enforcing a version still in a staged rollout.
4. To stop a prompt, save Normal for that platform. A player can retry from the screen. If another admin saved a change first, reload and review the new settings.

The client checks at startup and when returning to the foreground. Active checkouts finish before the screen appears. With no confirmed policy, an unavailable service does not prevent startup. Store destinations are built into the app. Staging never sends testers to the live app.

## Existing players

The first production client with this screen is 1.0.5. Earlier releases and the earlier staging build 44201 cannot show a remote prompt. Clients that cannot display custom cancellation terms receive an update message when requesting a paid booking quote with nonstandard terms. The standard policy gives a full refund at least 24 hours before kickoff, 50% from 10 to under 24 hours, and none under 10 hours. Free games and standard terms remain available. The compatibility check is for display, separate from eligibility, payment reconciliation, and cancellation.

On 1.0.4, the saved city can be changed under **Account → Home City → Change** when the player has no active booking or checkout. Recommend an update for global prize display, Bahrain onboarding, or a booking list that fails to refresh after a city switch with an older match under review.

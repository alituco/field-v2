-- Goal corrections are authorized and audited under the referee's staff identity.
ALTER TABLE fieldrush_rating_private.referee_goal_correction_context
  DROP CONSTRAINT referee_goal_correction_context_actor_id_fkey,
  ADD CONSTRAINT referee_goal_correction_context_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES public.referee_profiles (profile_id);

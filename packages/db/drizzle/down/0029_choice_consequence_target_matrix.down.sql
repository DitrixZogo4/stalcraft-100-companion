-- T-307 rollback: remove only the consequence target matrix constraint.
ALTER TABLE "choice_consequence_revisions"
  DROP CONSTRAINT IF EXISTS "choice_consequence_revisions_target_matrix_chk";

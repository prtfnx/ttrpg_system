"""Store pending character HP reviews from completed combat."""
import sqlalchemy as sa
from alembic import op

revision = "0019_combat_hp_offers"
down_revision = "0018_combat_move_effects"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("session_characters", sa.Column("combat_hp_offer", sa.JSON(none_as_null=True), nullable=True))


def downgrade() -> None:
    op.drop_column("session_characters", "combat_hp_offer")

"""Store private movement effects alongside accepted combat receipts."""
import sqlalchemy as sa
from alembic import op

revision = "0018_combat_move_effects"
down_revision = "0017_pending_combat_movement"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("combat_actions", sa.Column("movement_effects_json", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("combat_actions", "movement_effects_json")

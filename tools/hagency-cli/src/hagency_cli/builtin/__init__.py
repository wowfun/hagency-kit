from hagency_cli.builtin.core import CORE_PLUGIN
from hagency_cli.builtin.files import FILES_PLUGIN
from hagency_cli.builtin.model_proxy_extra import MODEL_PROXY_EXTRA_PLUGIN
from hagency_cli.builtin.profiles import PROFILES_PLUGIN
from hagency_cli.builtin.service import SERVICE_PLUGIN
from hagency_cli.builtin.sftp_extra import SFTP_EXTRA_PLUGIN
from hagency_cli.builtin.skills import SKILLS_PLUGIN
from hagency_cli.builtin.sources import SOURCES_PLUGIN
from hagency_cli.builtin.tools import TOOLS_PLUGIN

# Providers precede dependents so reconcile() activates all builtins in one pass;
# root command display order is set explicitly via CommandContribution.order.
BUILTIN_PLUGINS = (
    CORE_PLUGIN,
    SOURCES_PLUGIN,
    SKILLS_PLUGIN,
    TOOLS_PLUGIN,
    PROFILES_PLUGIN,
    FILES_PLUGIN,
    SFTP_EXTRA_PLUGIN,
    SERVICE_PLUGIN,
    MODEL_PROXY_EXTRA_PLUGIN,
)

__all__ = ["BUILTIN_PLUGINS"]

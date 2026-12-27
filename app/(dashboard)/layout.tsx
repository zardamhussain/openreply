import { I18nProvider } from "@/lib/i18n/provider";
import { getMessages } from "@/lib/i18n";
import { getI18n } from "@/lib/i18n/server";
import { redirect } from "next/navigation";
import DashboardShell from "@/components/dashboard-shell";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { ensureWorkspaceForUser } from "@/lib/workspace";

export async function generateMetadata() {
  const { t } = await getI18n();
  return { title: t("OpenReply - Open source Instagram comment-to-DM automation") };
}

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { locale } = await getI18n();
  const session = await auth();

  if (!session?.user?.id) {
    redirect("/login");
  }

  const workspace = await ensureWorkspaceForUser(
    session.user.id,
    session.user.email
  );
  const [accounts, memberships] = await Promise.all([
    prisma.socialAccount.findMany({
      where: { workspaceId: workspace.id },
      orderBy: { connectedAt: "desc" },
      select: { username: true },
    }),
    prisma.workspaceMember.findMany({
      where: { userId: session.user.id },
      orderBy: { createdAt: "asc" },
      select: { workspaceId: true, workspace: { select: { name: true } } },
    }),
  ]);

  return (
    <I18nProvider locale={locale} messages={getMessages(locale)}>
      <DashboardShell
        workspaceName={workspace.name}
        currentWorkspaceId={workspace.id}
        workspaces={memberships.map((m) => ({
          id: m.workspaceId,
          name: m.workspace.name,
        }))}
        accountUsername={accounts[0]?.username ?? null}
        accountCount={accounts.length}
      >
        {children}
      </DashboardShell>
    </I18nProvider>
  );
}

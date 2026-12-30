import { Avatar, AvatarFallback, AvatarImage } from "@follow/components/ui/avatar/index.jsx"
import { Button } from "@follow/components/ui/button/index.js"
import { env } from "@follow/shared/env.desktop"
import { whoami } from "@follow/store/user/getters"
import { cn } from "@follow/utils/utils"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { RelativeTime } from "~/components/ui/datetime"
import { apiFetch } from "~/lib/api-client"
import { useReplaceImgUrlIfNeed } from "~/lib/img-proxy"

const COMMENT_MAX_LENGTH = 2000
const COMMENTS_PAGE_LIMIT = 100

interface CommentAuthor {
  id: string
  name: string | null
  image: string | null
  handle: string | null
}

interface EntryComment {
  id: string
  entryId: string
  userId: string
  content: string
  createdAt: string
  user: CommentAuthor | null
}

interface CommentsPayload {
  comments: EntryComment[]
  total: number
  likeCount: number
  liked: boolean
}

interface ApiEnvelope<T> {
  code: number
  message?: string
  data?: T
}

/**
 * Same transport as ordinary API calls: cookie/session injected by `apiFetch`
 * (Electron forwards through the main process), envelope `{code,message,data}`.
 */
async function apiJson<T>(path: string, options?: { method?: string; body?: unknown }): Promise<T> {
  const request = new Request(`${env.VITE_API_URL}${path}`, {
    method: options?.method ?? "GET",
    cache: "no-store",
    ...(options?.body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(options.body),
        }),
  })

  const response = await apiFetch(request)
  let payload: ApiEnvelope<T> | null = null
  try {
    payload = (await response.json()) as ApiEnvelope<T>
  } catch {
    // Non-JSON response (proxy error page etc.) — surface the HTTP status.
  }
  if (!response.ok || payload?.code !== 0) {
    throw new Error(payload?.message || `HTTP ${response.status}`)
  }
  return payload.data as T
}

/**
 * Comments + likes at the bottom of an article.
 *
 * The author identity comes from the signed-in Q助理 account (server-side
 * `users.name` / `users.image`), so posting a comment needs no extra signup.
 */
export function EntryComments({ entryId }: { entryId: string }) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const replaceImgUrl = useReplaceImgUrlIfNeed()
  const [draft, setDraft] = useState("")
  const me = whoami()

  const queryKey = ["entry-comments", entryId] as const

  const commentsQuery = useQuery({
    queryKey,
    queryFn: () =>
      apiJson<CommentsPayload>(
        `/api/comments?entryId=${encodeURIComponent(entryId)}&limit=${COMMENTS_PAGE_LIMIT}`,
      ),
    staleTime: 30_000,
  })

  const data = commentsQuery.data

  const likeMutation = useMutation({
    mutationFn: (nextLiked: boolean) =>
      apiJson<{ liked: boolean; likeCount: number }>("/api/likes", {
        method: nextLiked ? "POST" : "DELETE",
        body: { entryId },
      }),
    onSuccess: (result) => {
      queryClient.setQueryData<CommentsPayload>(queryKey, (prev) =>
        prev ? { ...prev, liked: result.liked, likeCount: result.likeCount } : prev,
      )
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error))
    },
  })

  const submitMutation = useMutation({
    mutationFn: (content: string) =>
      apiJson<{ comment: EntryComment }>("/api/comments", {
        method: "POST",
        body: { entryId, content },
      }),
    onSuccess: ({ comment }) => {
      setDraft("")
      queryClient.setQueryData<CommentsPayload>(queryKey, (prev) =>
        prev
          ? { ...prev, comments: [comment, ...prev.comments], total: prev.total + 1 }
          : { comments: [comment], total: 1, likeCount: 0, liked: false },
      )
      toast.success(t("entry_content.comments_posted"))
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error))
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      apiJson<{ deleted: boolean }>(`/api/comments/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<CommentsPayload>(queryKey, (prev) =>
        prev
          ? {
              ...prev,
              comments: prev.comments.filter((comment) => comment.id !== id),
              total: Math.max(prev.total - 1, 0),
            }
          : prev,
      )
      toast.success(t("entry_content.comments_deleted"))
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : String(error))
    },
  })

  const handleSubmit = useCallback(() => {
    const content = draft.trim()
    if (!content || submitMutation.isPending) return
    submitMutation.mutate(content)
  }, [draft, submitMutation])

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault()
        handleSubmit()
      }
    },
    [handleSubmit],
  )

  const canSubmit = !!draft.trim() && !submitMutation.isPending
  const comments = data?.comments ?? []

  return (
    <section className="mt-10 border-t border-fill-secondary pb-16 pt-6">
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-baseline gap-1.5 text-base font-semibold">
          {t("entry_content.comments_title")}
          {!!data?.total && (
            <span className="text-sm font-normal tabular-nums text-text-tertiary">
              {data.total}
            </span>
          )}
        </h3>

        <button
          type="button"
          disabled={likeMutation.isPending || commentsQuery.isPending}
          onClick={() => likeMutation.mutate(!(data?.liked ?? false))}
          className={cn(
            "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm transition-colors",
            data?.liked
              ? "border-red/30 bg-red/10 text-red"
              : "border-fill-secondary text-text-secondary hover:bg-fill-secondary",
            "disabled:cursor-not-allowed disabled:opacity-60",
          )}
        >
          <i
            className={cn(
              "text-base",
              data?.liked ? "i-mgc-heart-cute-fi" : "i-mingcute-heart-line",
            )}
          />
          <span>
            {data?.liked ? t("entry_content.comments_liked") : t("entry_content.comments_like")}
          </span>
          {!!data?.likeCount && <span className="tabular-nums">{data.likeCount}</span>}
        </button>
      </div>

      {/* Composer */}
      <div className="mt-4 flex gap-3">
        <Avatar className="size-8">
          <AvatarImage src={replaceImgUrl(me?.image ?? undefined)} />
          <AvatarFallback>{(me?.name ?? "Q").slice(0, 2)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          {me ? (
            <>
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value.slice(0, COMMENT_MAX_LENGTH))}
                onKeyDown={handleKeyDown}
                rows={3}
                placeholder={t("entry_content.comments_placeholder")}
                className="w-full resize-none rounded-xl border border-fill-secondary bg-fill-quaternary/60 px-3 py-2 text-sm outline-none transition-colors placeholder:text-text-quaternary focus:border-accent"
              />
              <div className="mt-2 flex items-center justify-between">
                <span className="text-xs tabular-nums text-text-quaternary">
                  {draft.length}/{COMMENT_MAX_LENGTH}
                </span>
                <Button
                  size="sm"
                  isLoading={submitMutation.isPending}
                  disabled={!canSubmit}
                  onClick={handleSubmit}
                >
                  {t("entry_content.comments_submit")}
                </Button>
              </div>
            </>
          ) : (
            <p className="text-sm text-text-secondary">
              {t("entry_content.comments_login_required")}
            </p>
          )}
        </div>
      </div>

      {/* List */}
      <div className="mt-2">
        {commentsQuery.isPending ? (
          <p className="py-6 text-center text-sm text-text-tertiary">
            {t("entry_content.comments_loading")}
          </p>
        ) : commentsQuery.isError ? (
          <div className="flex flex-col items-center gap-2 py-6 text-sm text-text-secondary">
            <span>{t("entry_content.comments_load_failed")}</span>
            <Button variant="outline" size="sm" onClick={() => commentsQuery.refetch()}>
              {t("retry", { ns: "common" })}
            </Button>
          </div>
        ) : comments.length === 0 ? (
          <p className="py-6 text-center text-sm text-text-tertiary">
            {t("entry_content.comments_empty")}
          </p>
        ) : (
          <ul className="divide-y divide-fill-secondary">
            {comments.map((comment) => {
              const isMine = !!me && comment.userId === me.id
              return (
                <li key={comment.id} className="group flex gap-3 py-4">
                  <Avatar className="size-8">
                    <AvatarImage src={replaceImgUrl(comment.user?.image ?? undefined)} />
                    <AvatarFallback>{(comment.user?.name ?? "Q").slice(0, 2)}</AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {comment.user?.name ?? t("entry_content.comments_unknown_user")}
                      </span>
                      <span className="shrink-0 text-xs text-text-quaternary">
                        <RelativeTime date={comment.createdAt} />
                      </span>
                      {isMine && (
                        <button
                          type="button"
                          disabled={deleteMutation.isPending}
                          onClick={() => deleteMutation.mutate(comment.id)}
                          className="ml-auto shrink-0 text-xs text-text-quaternary opacity-0 transition-opacity hover:text-red group-hover:opacity-100"
                        >
                          {t("entry_content.comments_delete")}
                        </button>
                      )}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed">
                      {comment.content}
                    </p>
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        {!!data?.total && data.total > COMMENTS_PAGE_LIMIT && (
          <p className="py-2 text-center text-xs text-text-quaternary">
            {t("entry_content.comments_overflow", { count: data.total - COMMENTS_PAGE_LIMIT })}
          </p>
        )}
      </div>
    </section>
  )
}

import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { TagsService } from '@gitroom/nestjs-libraries/bolt-tags/tags.service';
import { postBatches } from '@gitroom/nestjs-libraries/chat/tools/post.batches';
import { AllProvidersSettings } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import { Integration } from '@prisma/client';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { POSTS_WIDGET_URI } from '@gitroom/nestjs-libraries/chat/ui/posts.widget';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import {
  ValidUrlExtension,
  ValidUrlPath,
} from '@gitroom/helpers/utils/valid.url.path';

const validUrlExtension = new ValidUrlExtension();
const validUrlPath = new ValidUrlPath();

// Same URL validation as MediaDto (valid.url.path) - each attachment must
// point to an allowed upload domain and a supported file extension.
const attachmentUrl = z
  .string()
  .refine((url) => validUrlPath.validate(url, {} as any), {
    message: validUrlPath.defaultMessage({} as any),
  })
  .refine((url) => validUrlExtension.validate(url, {} as any), {
    message: validUrlExtension.defaultMessage({} as any),
  });

// Attachments are either a plain URL string or { path, alt?, thumbnail?,
// thumbnailTimestamp? }, the same per-media fields as the public API.
export const attachment = z.union([
  attachmentUrl,
  z.object({
    path: attachmentUrl,
    alt: z.string().optional(),
    thumbnail: attachmentUrl.optional(),
    thumbnailTimestamp: z.number().int().min(0).optional(),
  }),
]);

export const toMedia = (
  a:
    | string
    | {
        path: string;
        alt?: string;
        thumbnail?: string;
        thumbnailTimestamp?: number;
      }
) =>
  typeof a === 'string'
    ? { path: a }
    : {
        path: a.path,
        alt: a.alt,
        thumbnail: a.thumbnail,
        thumbnailTimestamp: a.thumbnailTimestamp,
      };

dayjs.extend(utc);

@Injectable()
export class IntegrationSchedulePostTool implements AgentToolInterface {
  constructor(
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _tagsService: TagsService
  ) {}
  name = 'integrationSchedulePostTool';

  run() {
    return createTool({
      id: 'schedulePostTool',
      mcp: {
        annotations: {
          title: 'Schedule Social Media Post',
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        // apps that support MCP Apps show the created posts in a widget
        _meta: {
          ui: {
            resourceUri: POSTS_WIDGET_URI,
          },
        },
      },
      description: `
Use this when the user wants to create a draft, scheduled, or immediate social media post on their connected channels, based on the integrationSchema tool.
Examples of the input shape:

A single LinkedIn post with one comment
- socialPost array length will be one
- postsAndComments array length will be two (one for the post, one for the comment)

20 Facebook posts each on individual days without comments
- socialPost array length will be 20
- postsAndComments array length will be one

Channels sent in one call with the same date and type become ONE post with a variation per channel (one calendar entry, edited and deleted together), like a multi-channel post made in the editor: give each channel its own content and attachments (e.g. a longer text for Facebook and LinkedIn, the same image everywhere). Entries with different dates stay separate posts.
Do not use this to update or delete existing posts.
On success, each item in output contains a previewUrl the user can open to see the post.
If validation fails, the result contains output.errors describing what to fix; the call can be retried with corrected parameters.
`,
      inputSchema: z.object({
        socialPost: z
          .array(
            z.object({
              integrationId: z
                .string()
                .describe('The id of the integration (not internal id)'),
              isPremium: z
                .boolean()
                .describe(
                  "If the integration is X, return if it's premium or not"
                ),
              date: z.string().describe('The date of the post in UTC time'),
              shortLink: z
                .boolean()
                .describe(
                  'If the post has a link inside, we can ask the user if they want to add a short link'
                ),
              type: z
                .enum(['draft', 'schedule', 'now'])
                .describe(
                  'The type of the post, if we pass now, we should pass the current date also'
                ),
              tags: z
                .array(z.string())
                .optional()
                .describe(
                  'Optional post tags (the colored labels on the calendar, never published): names or ids from boltTagsTool. They must exist already. Channels sent as one post share all of their tags'
                ),
              postsAndComments: z
                .array(
                  z.object({
                    content: z
                      .string()
                      .describe(
                        'The content of the post, HTML, Each line must be wrapped in <p> here is the possible tags: h1, h2, h3, u, strong, li, ul, p (you can\'t have u and strong together), img (<img src="...">) only when the integration rules say pictures go inside the content, and span only for a mention in the exact format given by a mention tool from the integrationSchema tools'
                      ),
                    attachments: z
                      .array(attachment)
                      .describe(
                        'The media of the post: either an uploaded media URL string, or { path, alt?, thumbnail?, thumbnailTimestamp? } where path is the uploaded media URL, alt is its alt text, thumbnail is the path of an uploaded jpeg/png (returned by uploadFromUrlTool) used as the video thumbnail / cover, and thumbnailTimestamp is the video frame to use as the cover, in milliseconds'
                      ),
                  })
                )
                .describe(
                  'first item is the post, every other item is the comments'
                ),
              settings: z
                .array(
                  z.object({
                    key: z
                      .string()
                      .describe('Name of the settings key to pass'),
                    value: z
                      .any()
                      .describe(
                        'Value of the key, always prefer the id then label if possible. When the settings schema says a field is an id, pass the id returned by the channel tools, never the display label'
                      ),
                  })
                )
                .describe(
                  'This relies on the integrationSchema tool to get the settings [input:settings]'
                ),
            })
          )
          .describe('Individual post'),
      }),
      outputSchema: z.object({
        output: z
          .array(
            z.object({
              postId: z.string(),
              integration: z.string(),
              previewUrl: z
                .string()
                .describe(
                  'Public preview page of the created post, share it with the user'
                ),
              integrationName: z.string().optional(),
              platform: z.string().optional(),
              integrationPicture: z
                .string()
                .nullable()
                .optional()
                .describe(
                  "The channel's profile picture URL, null when it has none"
                ),
              // what was created, for the posts widget: hosts don't all send
              // the tool input to the widget
              publishDate: z.string().optional().describe('UTC time'),
              type: z.enum(['draft', 'schedule', 'now']).optional(),
              content: z
                .string()
                .optional()
                .describe('The content of the post'),
              attachments: z
                .array(attachment)
                .optional()
                .describe('The media of the post'),
            })
          )
          .or(z.object({ errors: z.string() })),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;
        const finalOutput = [];

        // Bolt Advantage: check every tag before anything is created
        const batches = postBatches(inputData.socialPost as any[]);
        const batchTags: { value: string; label: string }[][] = [];
        try {
          for (const bucket of batches) {
            const wanted = bucket.flatMap((p: any) => p.tags || []);
            const tags = wanted.length
              ? await this._tagsService.pick(organizationId, wanted)
              : [];
            batchTags.push(
              tags.map((t) => ({ value: t.name, label: t.name }))
            );
          }
        } catch (err: any) {
          return { output: { errors: err?.message || 'Could not read the tags' } };
        }

        const integrations = {} as Record<string, Integration>;
        for (const platform of inputData.socialPost) {
          integrations[platform.integrationId] =
            await this._integrationService.getIntegrationById(
              organizationId,
              platform.integrationId
            );

          // Same server-side validation as the dashboard / public API
          // (settings DTO + media checkValidity + empty / too-long content).
          const settings = platform.settings.reduce(
            (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
              ...acc,
              [s.key]: s.value,
            }),
            {} as AllProvidersSettings
          );

          const [validation] = await this._postsService.validatePosts(
            organizationId,
            [
              {
                integration: { id: platform.integrationId },
                settings,
                value: platform.postsAndComments.map((p: any) => ({
                  content: p.content,
                  image: (p.attachments || []).map(toMedia),
                })),
              },
            ]
          );

          if (validation.emptyContent) {
            return {
              output: {
                errors: `${validation.name}: Your post should have at least one character or one image.`,
              },
            };
          }

          if (platform.type !== 'draft') {
            if (!validation.valid) {
              return {
                output: {
                  errors: `${validation.name}: ${
                    validation.settingsError || 'Please fix your settings'
                  }, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }

            if (validation.errors !== true) {
              return {
                output: {
                  errors: `${validation.name}: ${validation.errors}, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }

            if (validation.tooLong) {
              return {
                output: {
                  errors: `${validation.name}: The maximum characters is ${validation.maximumCharacters}, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }
          }
        }

        // Bolt Advantage: channels sent together for the same time and type
        // are saved in one go, so they are one post with a variation per
        // channel, like the editor makes (one calendar entry, edited and
        // deleted together). Different times stay separate posts.
        for (const [index, bucket] of batches.entries()) {
          const channelPosts = bucket.map((post: any) => {
            const integration = integrations[post.integrationId];
            if (!integration) {
              throw new Error('Integration not found');
            }
            return {
              integration,
              group: makeId(10),
              settings: post.settings.reduce(
                (
                  acc: AllProvidersSettings,
                  s: { key: string; value: any }
                ) => ({
                  ...acc,
                  [s.key]: s.value,
                }),
                {
                  __type: integration.providerIdentifier,
                } as AllProvidersSettings
              ),
              value: post.postsAndComments.map((p: any) => ({
                content: p.content,
                id: makeId(10),
                delay: 0,
                image: p.attachments.map((a: any) => ({
                  id: makeId(10),
                  ...toMedia(a),
                })),
              })),
            };
          });

          const output = await this._postsService.createPost(
            organizationId,
            {
              date: bucket[0].date,
              type: bucket[0].type as 'draft' | 'schedule' | 'now',
              shortLink: bucket.some((p: any) => p.shortLink),
              tags: batchTags[index],
              posts: channelPosts,
            },
            'MCP'
          );
          // Same public preview page the calendar "Preview Post" button opens.
          // Bolt Advantage: one result per channel of the batch, matched by
          // channel id, so each gets its own channel details for the widget
          finalOutput.push(
            ...output.map((p: any, i: number) => {
              const post: any =
                bucket.find((b: any) => b.integrationId === p.integration) ||
                bucket[i];
              const integration = integrations[post.integrationId];
              return {
                ...p,
                previewUrl: `${process.env.FRONTEND_URL}/p/${p.postId}?share=true`,
                // the channel, as postsListTool names it
                integrationName: integration.name,
                platform: integration.providerIdentifier,
                integrationPicture: integration.picture || null,
                publishDate: dayjs.utc(post.date).format('YYYY-MM-DDTHH:mm:ss'),
                type: post.type,
                content: post.postsAndComments[0]?.content || '',
                attachments: post.postsAndComments[0]?.attachments || [],
              };
            })
          );
        }

        return {
          output: finalOutput,
        };
      },
    });
  }
}

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import fetch from 'node-fetch';
import nodemailer from 'nodemailer';
import cron from 'node-cron';
import express from 'express';
import { createServer } from 'http';
class InstagramTokenManager {
    constructor(appId, appSecret, redirectUri = 'http://localhost:3000/auth/callback') {
        this.appId = appId;
        this.appSecret = appSecret;
        this.redirectUri = redirectUri;
    }
    getAuthorizationUrl() {
        const baseUrl = 'https://www.facebook.com/v18.0/dialog/oauth';
        const params = new URLSearchParams({
            client_id: this.appId,
            redirect_uri: this.redirectUri,
            scope: 'instagram_basic,pages_read_engagement,instagram_manage_insights,pages_show_list',
            response_type: 'code'
        });
        return `${baseUrl}?${params.toString()}`;
    }
    async getShortLivedToken(authorizationCode) {
        const url = 'https://graph.facebook.com/v18.0/oauth/access_token';
        const params = new URLSearchParams({
            client_id: this.appId,
            client_secret: this.appSecret,
            redirect_uri: this.redirectUri,
            code: authorizationCode
        });
        const response = await fetch(`${url}?${params.toString()}`);
        const data = await response.json();
        if (data.error) {
            throw new Error(`Token exchange failed: ${data.error.message}`);
        }
        return data.access_token;
    }
    async getLongLivedToken(shortLivedToken) {
        const url = 'https://graph.facebook.com/v18.0/oauth/access_token';
        const params = new URLSearchParams({
            grant_type: 'fb_exchange_token',
            client_id: this.appId,
            client_secret: this.appSecret,
            fb_exchange_token: shortLivedToken
        });
        const response = await fetch(`${url}?${params.toString()}`);
        const data = await response.json();
        if (data.error) {
            throw new Error(`Long-lived token exchange failed: ${data.error.message}`);
        }
        return {
            access_token: data.access_token,
            expires_in: data.expires_in
        };
    }
    async getInstagramBusinessAccountId(accessToken) {
        const pagesResponse = await fetch(`https://graph.facebook.com/v18.0/me/accounts?access_token=${accessToken}`);
        const pagesData = await pagesResponse.json();
        if (!pagesData.data || pagesData.data.length === 0) {
            throw new Error('No Facebook pages found. You need a Facebook page connected to your Instagram business account.');
        }
        for (const page of pagesData.data) {
            try {
                const igResponse = await fetch(`https://graph.facebook.com/v18.0/${page.id}?fields=instagram_business_account&access_token=${accessToken}`);
                const igData = await igResponse.json();
                if (igData.instagram_business_account) {
                    return igData.instagram_business_account.id;
                }
            }
            catch (error) {
                continue;
            }
        }
        throw new Error('No Instagram business account found. Make sure your Instagram account is connected to a Facebook page and is set to business/creator account.');
    }
    async completeSetup(authorizationCode) {
        try {
            const shortToken = await this.getShortLivedToken(authorizationCode);
            const longTokenData = await this.getLongLivedToken(shortToken);
            const businessAccountId = await this.getInstagramBusinessAccountId(longTokenData.access_token);
            return {
                accessToken: longTokenData.access_token,
                businessAccountId: businessAccountId,
                expiresIn: longTokenData.expires_in
            };
        }
        catch (error) {
            throw new Error(`Setup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
}
class InstagramAnalyticsServer {
    constructor() {
        this.accessToken = '';
        this.instagramBusinessAccountId = '';
        this.emailConfig = {};
        this.tokenManager = null;
        this.authServer = null;
        this.server = new Server({
            name: 'instagram-analytics-server',
            version: '1.0.0',
        }, {
            capabilities: {
                tools: {},
            },
        });
        this.setupToolHandlers();
        this.setupWeeklyCron();
    }
    setupToolHandlers() {
        this.server.setRequestHandler(ListToolsRequestSchema, async () => {
            return {
                tools: [
                    {
                        name: 'setup_instagram_app',
                        description: 'Configure Instagram app credentials for token generation',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                appId: {
                                    type: 'string',
                                    description: 'Facebook App ID'
                                },
                                appSecret: {
                                    type: 'string',
                                    description: 'Facebook App Secret'
                                },
                                redirectUri: {
                                    type: 'string',
                                    description: 'Redirect URI (default: http://localhost:3000/auth/callback)',
                                    default: 'http://localhost:3000/auth/callback'
                                }
                            },
                            required: ['appId', 'appSecret']
                        }
                    },
                    {
                        name: 'start_auth_server',
                        description: 'Start local web server for Instagram OAuth flow',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                port: {
                                    type: 'number',
                                    description: 'Port to run auth server on (default: 3000)',
                                    default: 3000
                                }
                            }
                        }
                    },
                    {
                        name: 'get_auth_url',
                        description: 'Get Instagram authorization URL for manual OAuth flow',
                        inputSchema: {
                            type: 'object',
                            properties: {}
                        }
                    },
                    {
                        name: 'complete_auth_with_code',
                        description: 'Complete Instagram authentication with authorization code',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                authorizationCode: {
                                    type: 'string',
                                    description: 'Authorization code from Instagram OAuth callback'
                                }
                            },
                            required: ['authorizationCode']
                        }
                    },
                    {
                        name: 'stop_auth_server',
                        description: 'Stop the local auth server',
                        inputSchema: {
                            type: 'object',
                            properties: {}
                        }
                    },
                    {
                        name: 'get_instagram_metrics',
                        description: 'Get Instagram account performance metrics',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                days: {
                                    type: 'number',
                                    description: 'Number of days to get metrics for (default: 7)',
                                    default: 7
                                }
                            }
                        }
                    },
                    {
                        name: 'setup_instagramcredentials',
                        description: 'Set up Instagram API credentials (for manual token setup)',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                accessToken: {
                                    type: 'string',
                                    description: 'Instagram Graph API access token'
                                },
                                businessAccountId: {
                                    type: 'string',
                                    description: 'Instagram Business Account ID'
                                }
                            },
                            required: ['accessToken', 'businessAccountId']
                        }
                    },
                    {
                        name: 'send_weekly_report',
                        description: 'Manually trigger weekly report email',
                        inputSchema: {
                            type: 'object',
                            properties: {}
                        }
                    },
                    {
                        name: 'get_recent_posts',
                        description: 'Get recent posts with their metrics',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                limit: {
                                    type: 'number',
                                    description: 'Number of recent posts to fetch (default: 10)',
                                    default: 10
                                }
                            }
                        }
                    },
                    {
                        name: 'setup_emailcredentials',
                        description: 'Set up email credentials',
                        inputSchema: {
                            type: 'object',
                            properties: {
                                emailConfig: {
                                    type: 'object',
                                    properties: {
                                        service: { type: 'string', description: 'Email service (gmail, outlook, etc.)' },
                                        user: { type: 'string', description: 'Email address' },
                                        pass: { type: 'string', description: 'Email password or app password' },
                                        to: { type: 'string', description: 'Recipient email address' }
                                    },
                                    required: ['service', 'user', 'pass', 'to']
                                }
                            },
                            required: ['emailConfig']
                        }
                    }
                ]
            };
        });
        this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
            const { name, arguments: args } = request.params;
            try {
                switch (name) {
                    case 'setup_instagram_app':
                        return await this.setupInstagramApp(args);
                    case 'start_auth_server':
                        return await this.startAuthServer(args?.port || 3000);
                    case 'get_auth_url':
                        return await this.getAuthUrl();
                    case 'complete_auth_with_code':
                        return await this.completeAuthWithCode(args?.authorizationCode);
                    case 'stop_auth_server':
                        return await this.stopAuthServer();
                    case 'setup_instagramcredentials':
                        return await this.setupInstagramCredentials(args);
                    case 'setup_emailcredentials':
                        return await this.setupEmailCredentials(args);
                    case 'get_instagram_metrics':
                        return await this.getInstagramMetrics(args?.days || 7);
                    case 'get_recent_posts':
                        return await this.getRecentPosts(args?.limit || 10);
                    case 'send_weekly_report':
                        return await this.sendWeeklyReport();
                    default:
                        throw new Error(`Unknown tool: ${name}`);
                }
            }
            catch (error) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`
                        }
                    ]
                };
            }
        });
    }
    async setupInstagramApp(args) {
        const { appId, appSecret, redirectUri = 'http://localhost:3000/auth/callback' } = args;
        this.tokenManager = new InstagramTokenManager(appId, appSecret, redirectUri);
        return {
            content: [
                {
                    type: 'text',
                    text: `Instagram app configured successfully!\nApp ID: ${appId}\nRedirect URI: ${redirectUri}\n\nNext steps:\n1. Use 'start_auth_server' to start the OAuth flow\n2. Or use 'get_auth_url' for manual OAuth`
                }
            ]
        };
    }
    async startAuthServer(port = 3000) {
        if (!this.tokenManager) {
            throw new Error('Instagram app not configured. Use setup_instagram_app first.');
        }
        if (this.authServer) {
            throw new Error('Auth server is already running. Use stop_auth_server to stop it first.');
        }
        const app = express();
        app.get('/auth', (req, res) => {
            const authUrl = this.tokenManager.getAuthorizationUrl();
            res.redirect(authUrl);
        });
        app.get('/auth/callback', async (req, res) => {
            try {
                const code = req.query.code;
                if (!code) {
                    throw new Error('No authorization code received');
                }
                const result = await this.tokenManager.completeSetup(code);
                this.accessToken = result.accessToken;
                this.instagramBusinessAccountId = result.businessAccountId;
                res.json({
                    success: true,
                    message: 'Instagram authentication completed successfully!',
                    accessToken: result.accessToken,
                    businessAccountId: result.businessAccountId,
                    expiresIn: result.expiresIn,
                    expiresAt: new Date(Date.now() + result.expiresIn * 1000).toISOString()
                });
            }
            catch (error) {
                res.status(400).json({
                    success: false,
                    error: error instanceof Error ? error.message : 'Unknown error'
                });
            }
        });
        app.get('/status', (req, res) => {
            res.json({
                authenticated: !!this.accessToken,
                businessAccountId: this.instagramBusinessAccountId || null,
                emailConfigured: !!this.emailConfig.user
            });
        });
        this.authServer = createServer(app);
        return new Promise((resolve) => {
            this.authServer.listen(port, () => {
                resolve({
                    content: [
                        {
                            type: 'text',
                            text: `🚀 Auth server started on http://localhost:${port}\n\n📱 To authenticate Instagram:\n1. Visit: http://localhost:${port}/auth\n2. Complete Instagram authorization\n3. Your credentials will be automatically configured\n\n📊 Check status: http://localhost:${port}/status`
                        }
                    ]
                });
            });
        });
    }
    async getAuthUrl() {
        if (!this.tokenManager) {
            throw new Error('Instagram app not configured. Use setup_instagram_app first.');
        }
        const authUrl = this.tokenManager.getAuthorizationUrl();
        return {
            content: [
                {
                    type: 'text',
                    text: `🔗 Instagram Authorization URL:\n${authUrl}\n\n📝 Steps:\n1. Visit the URL above\n2. Complete Instagram authorization\n3. Copy the 'code' parameter from the redirect URL\n4. Use 'complete_auth_with_code' with that code`
                }
            ]
        };
    }
    async completeAuthWithCode(authorizationCode) {
        if (!this.tokenManager) {
            throw new Error('Instagram app not configured. Use setup_instagram_app first.');
        }
        const result = await this.tokenManager.completeSetup(authorizationCode);
        this.accessToken = result.accessToken;
        this.instagramBusinessAccountId = result.businessAccountId;
        return {
            content: [
                {
                    type: 'text',
                    text: `✅ Instagram authentication completed!\n\n📊 Credentials:\n- Access Token: ${result.accessToken.substring(0, 20)}...\n- Business Account ID: ${result.businessAccountId}\n- Expires In: ${result.expiresIn} seconds (${Math.round(result.expiresIn / 86400)} days)\n- Expires At: ${new Date(Date.now() + result.expiresIn * 1000).toISOString()}\n\n🎉 You can now use Instagram analytics tools!\n💌 Don't forget to configure email settings for reports.`
                }
            ]
        };
    }
    async stopAuthServer() {
        if (!this.authServer) {
            return {
                content: [
                    {
                        type: 'text',
                        text: 'No auth server is currently running.'
                    }
                ]
            };
        }
        return new Promise((resolve) => {
            this.authServer.close(() => {
                this.authServer = null;
                resolve({
                    content: [
                        {
                            type: 'text',
                            text: '🛑 Auth server stopped successfully.'
                        }
                    ]
                });
            });
        });
    }
    async setupInstagramCredentials(args) {
        this.accessToken = args.accessToken;
        this.instagramBusinessAccountId = args.businessAccountId;
        try {
            await this.validateInstagramCredentials();
            return {
                content: [
                    {
                        type: 'text',
                        text: 'Instagram credentials successfully configured and validated!'
                    }
                ]
            };
        }
        catch (error) {
            throw new Error(`Instagram credential validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
    async setupEmailCredentials(args) {
        this.emailConfig = args.emailConfig;
        try {
            await this.validateEmailCredentials();
            return {
                content: [
                    {
                        type: 'text',
                        text: 'Email credentials successfully configured and validated!'
                    }
                ]
            };
        }
        catch (error) {
            throw new Error(`Email credential validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
    async setupCredentials(args) {
        this.accessToken = args.accessToken;
        this.instagramBusinessAccountId = args.businessAccountId;
        this.emailConfig = args.emailConfig;
        try {
            await this.validateInstagramCredentials();
            await this.validateEmailCredentials();
            return {
                content: [
                    {
                        type: 'text',
                        text: 'Credentials successfully configured and validated!'
                    }
                ]
            };
        }
        catch (error) {
            throw new Error(`Credential validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
    async validateInstagramCredentials() {
        const url = `https://graph.facebook.com/v18.0/${this.instagramBusinessAccountId}?fields=id,username&access_token=${this.accessToken}`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error('Invalid Instagram credentials');
        }
        const data = await response.json();
        return data;
    }
    async validateEmailCredentials() {
        const transporter = nodemailer.createTransport({
            service: this.emailConfig.service,
            auth: {
                user: this.emailConfig.user,
                pass: this.emailConfig.pass
            }
        });
        await transporter.verify();
    }
    async getInstagramMetrics(days = 7) {
        if (!this.accessToken || !this.instagramBusinessAccountId) {
            throw new Error('Instagram credentials not configured. Use setup_instagramcredentials first.');
        }
        const since = new Date();
        since.setDate(since.getDate() - days);
        const until = new Date();
        const insightsUrl = `https://graph.facebook.com/v18.0/${this.instagramBusinessAccountId}/insights?metric=follower_count,media_count,reach,impressions,profile_views,website_clicks&period=day&since=${since.toISOString().split('T')[0]}&until=${until.toISOString().split('T')[0]}&access_token=${this.accessToken}`;
        const insightsResponse = await fetch(insightsUrl);
        if (!insightsResponse.ok) {
            throw new Error(`Failed to fetch insights: ${insightsResponse.statusText}`);
        }
        const insightsData = await insightsResponse.json();
        const accountUrl = `https://graph.facebook.com/v18.0/${this.instagramBusinessAccountId}?fields=followers_count,media_count&access_token=${this.accessToken}`;
        const accountResponse = await fetch(accountUrl);
        const accountData = await accountResponse.json();
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        period: `${days} days`,
                        account_metrics: accountData,
                        insights: insightsData,
                        generated_at: new Date().toISOString()
                    }, null, 2)
                }
            ]
        };
    }
    async getRecentPosts(limit = 10) {
        if (!this.accessToken || !this.instagramBusinessAccountId) {
            throw new Error('Instagram credentials not configured');
        }
        const url = `https://graph.facebook.com/v18.0/${this.instagramBusinessAccountId}/media?fields=id,caption,media_type,timestamp,like_count,comments_count&limit=${limit}&access_token=${this.accessToken}`;
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`Failed to fetch posts: ${response.statusText}`);
        }
        const data = await response.json();
        const postsWithInsights = await Promise.all(data.data.map(async (post) => {
            try {
                const insightsUrl = `https://graph.facebook.com/v18.0/${post.id}/insights?metric=reach,impressions&access_token=${this.accessToken}`;
                const insightsResponse = await fetch(insightsUrl);
                if (insightsResponse.ok) {
                    const insights = await insightsResponse.json();
                    return { ...post, insights: insights.data };
                }
                else {
                    return { ...post, insights: null };
                }
            }
            catch (error) {
                return { ...post, insights: null };
            }
        }));
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify(postsWithInsights, null, 2)
                }
            ]
        };
    }
    generateHtmlTable(metrics, posts) {
        const formatDate = (dateString) => {
            return new Date(dateString).toLocaleDateString();
        };
        const formatNumber = (num) => {
            return num.toLocaleString();
        };
        let html = `
      <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; margin: 20px; }
            h1, h2 { color: #333; }
            table { border-collapse: collapse; width: 100%; margin: 20px 0; }
            th, td { border: 1px solid #ddd; padding: 12px; text-align: left; }
            th { background-color: #f2f2f2; font-weight: bold; }
            tr:nth-child(even) { background-color: #f9f9f9; }
            .metric-value { font-weight: bold; color: #0066cc; }
            .summary { background-color: #e8f4f8; padding: 15px; border-radius: 5px; margin-bottom: 20px; }
          </style>
        </head>
        <body>
          <h1>📊 Weekly Instagram Analytics Report</h1>
          <p><strong>Report Period:</strong> ${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toLocaleDateString()} - ${new Date().toLocaleDateString()}</p>
          
          <div class="summary">
            <h2>📈 Account Overview</h2>
            <p><strong>Total Followers:</strong> <span class="metric-value">${formatNumber(metrics.account_metrics?.followers_count || 0)}</span></p>
            <p><strong>Total Posts:</strong> <span class="metric-value">${formatNumber(metrics.account_metrics?.media_count || 0)}</span></p>
          </div>

          <h2>📱 Recent Posts Performance</h2>
          <table>
            <thead>
              <tr>
                <th>Post Date</th>
                <th>Media Type</th>
                <th>Caption Preview</th>
                <th>Likes</th>
                <th>Comments</th>
                <th>Engagement Rate</th>
              </tr>
            </thead>
            <tbody>
    `;
        posts.forEach(post => {
            const caption = post.caption ? post.caption.substring(0, 50) + '...' : 'No caption';
            const engagementRate = ((post.like_count + post.comments_count) / (metrics.account_metrics?.followers_count || 1) * 100).toFixed(2);
            html += `
        <tr>
          <td>${formatDate(post.timestamp)}</td>
          <td>${post.media_type}</td>
          <td>${caption}</td>
          <td>${formatNumber(post.like_count)}</td>
          <td>${formatNumber(post.comments_count)}</td>
          <td>${engagementRate}%</td>
        </tr>
      `;
        });
        html += `
            </tbody>
          </table>

          <div class="summary">
            <h2>💡 Quick Insights</h2>
            <ul>
              <li>Total posts analyzed: ${posts.length}</li>
              <li>Average likes per post: ${formatNumber(Math.round(posts.reduce((sum, post) => sum + post.like_count, 0) / posts.length))}</li>
              <li>Average comments per post: ${formatNumber(Math.round(posts.reduce((sum, post) => sum + post.comments_count, 0) / posts.length))}</li>
              <li>Most engaging post: ${posts.sort((a, b) => (b.like_count + b.comments_count) - (a.like_count + a.comments_count))[0]?.caption?.substring(0, 50) || 'N/A'}...</li>
            </ul>
          </div>

          <p><small>Report generated on ${new Date().toLocaleString()}</small></p>
        </body>
      </html>
    `;
        return html;
    }
    async generateHtmlReport(days = 7, postsLimit = 10) {
        try {
            if (!this.accessToken || !this.instagramBusinessAccountId) {
                throw new Error('Instagram credentials not configured. Please set up credentials first.');
            }
            // Get metrics and recent posts
            const metricsResult = await this.getInstagramMetrics(days);
            const postsResult = await this.getRecentPosts(postsLimit);
            const metrics = JSON.parse(metricsResult.content[0].text);
            const posts = JSON.parse(postsResult.content[0].text);
            // Generate HTML content
            const htmlContent = this.generateHtmlTable(metrics, posts);
            return {
                content: [
                    {
                        type: 'text',
                        text: htmlContent
                    }
                ]
            };
        }
        catch (error) {
            throw new Error(`Failed to generate HTML report: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
    async sendWeeklyReport() {
        try {
            if (!this.accessToken || !this.instagramBusinessAccountId || !this.emailConfig.user) {
                throw new Error('Credentials not configured. Please run setup tools first.');
            }
            const metricsResult = await this.getInstagramMetrics(7);
            const postsResult = await this.getRecentPosts(10);
            const metrics = JSON.parse(metricsResult.content[0].text);
            const posts = JSON.parse(postsResult.content[0].text);
            const htmlContent = this.generateHtmlTable(metrics, posts);
            const transporter = nodemailer.createTransport({
                service: this.emailConfig.service,
                auth: {
                    user: this.emailConfig.user,
                    pass: this.emailConfig.pass
                }
            });
            const mailOptions = {
                from: this.emailConfig.user,
                to: this.emailConfig.to,
                subject: `📊 Weekly Instagram Analytics Report - ${new Date().toLocaleDateString()}`,
                html: htmlContent
            };
            await transporter.sendMail(mailOptions);
            return {
                content: [
                    {
                        type: 'text',
                        text: 'Weekly report sent successfully!'
                    }
                ]
            };
        }
        catch (error) {
            throw new Error(`Failed to send weekly report: ${error instanceof Error ? error.message : 'Unknown error'}`);
        }
    }
    setupWeeklyCron() {
        cron.schedule('0 9 * * 1', async () => {
            try {
                if (this.accessToken && this.instagramBusinessAccountId && this.emailConfig.user) {
                    await this.sendWeeklyReport();
                }
            }
            catch (error) {
                // Error sending weekly report
            }
        });
    }
    async run() {
        const transport = new StdioServerTransport();
        await this.server.connect(transport);
    }
}
const server = new InstagramAnalyticsServer();
server.run().catch(() => { });
//# sourceMappingURL=instagram-mcp.js.map
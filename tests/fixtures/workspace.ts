import type { Host, Workspace } from '../../src/shared/model'

// Historical demo records are test fixtures only, never application defaults.
export function createDemo(): Workspace {
  const hosts: Host[] = [
    ['edge-gateway-01','192.0.2.10','生产环境',['网关','Ubuntu']],
    ['api-server-01','192.0.2.21','生产环境',['API','Rocky Linux']],
    ['api-server-02','192.0.2.22','生产环境',['API','Rocky Linux']],
    ['postgres-primary','192.0.2.30','数据库',['PostgreSQL','主库']],
    ['redis-cache','192.0.2.31','数据库',['Redis','缓存']],
    ['staging-web','198.51.100.10','测试环境',['Web','Ubuntu']],
    ['dev-sandbox','198.51.100.20','开发环境',['开发','Debian']],
    ['build-runner','203.0.113.10','开发环境',['CI/CD','Ubuntu']],
  ].map((row,i) => ({ id: `demo-${i}`, name: row[0] as string, address: row[1] as string, port: 22, username: i === 3 ? 'postgres' : 'deploy', group: row[2] as string, tags: row[3] as string[], favorite: [0,1,3].includes(i), auth: 'key', note: '界面演示主机，使用文档保留地址，不会发起真实连接。' }))
  return { version: 1, hosts, groups: ['生产环境','测试环境','开发环境','数据库'], theme: 'dark', demo: true }
}

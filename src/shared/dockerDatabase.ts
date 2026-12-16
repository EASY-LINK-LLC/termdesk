export const dockerDatabases = {
  mysql: {image:'mysql', tags:['8.4'], port:3306, mount:'/var/lib/mysql'},
  postgresql: {image:'postgres', tags:['17','16'], port:5432, mount:'/var/lib/postgresql/data'},
  redis: {image:'redis', tags:['8','7.4'], port:6379, mount:'/data'},
} as const
export type DockerDatabase = keyof typeof dockerDatabases
export type DatabaseAction =
  | {product:DockerDatabase; action:'deploy'; port:number; tag:string}
  | {product:DockerDatabase; action:'remove'; containerId:string}
export interface DatabaseContainer {id:string; name:string; image:string; state:string; status:string; ports:string; managed:boolean}
export interface DatabaseInventory {containers:Record<DockerDatabase,DatabaseContainer[]>; error:string; permissionDenied?:boolean}

export function isDockerDatabase(id:unknown):id is DockerDatabase {
  return typeof id==='string' && Object.hasOwn(dockerDatabases,id)
}

export function databaseCompose(product:DockerDatabase,port:number,tag:string) {
  const spec=dockerDatabases[product]
  if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('端口范围为 1–65535')
  if (!spec.tags.some(value=>value===tag)) throw new Error('请选择支持的镜像版本')
  const envKey={mysql:'MYSQL_ROOT_PASSWORD',postgresql:'POSTGRES_PASSWORD',redis:'REDIS_PASSWORD'}[product]
  const probe={
    mysql:'MYSQL_PWD="$$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h127.0.0.1 -uroot -Nse "SELECT 1" | grep -qx 1',
    postgresql:'PGPASSWORD="$$POSTGRES_PASSWORD" psql -w -h 127.0.0.1 -U postgres -d postgres -Atqc "SELECT 1" | grep -qx 1',
    redis:'REDISCLI_AUTH="$$REDIS_PASSWORD" redis-cli --raw ping | grep -qx PONG'
  }[product]
  const lines=[
    'services:', '  database:', '    image: docker.io/library/'+spec.image+':'+tag,
    '    container_name: termdesk-'+product, '    restart: unless-stopped',
    '    stop_grace_period: 60s',
    '    logging:', '      driver: local', '      options:', '        max-size: "20m"', '        max-file: "5"',
    '    healthcheck:', '      test: '+JSON.stringify(['CMD-SHELL',probe]),
    '      interval: 10s', '      timeout: 5s', '      retries: 6', '      start_period: 40s',
    '    labels:', '      com.termdesk.database: '+product,
    '    ports:', '      - "127.0.0.1:'+port+':'+spec.port+'"',
    '    volumes:', '      - ./data:'+spec.mount,
    '    environment:', '      '+envKey+': ${DB_PASSWORD:?请在 .env 中设置 DB_PASSWORD}',
  ]
  if(product==='postgresql')lines.push('    shm_size: 256mb')
  if(product==='redis')lines.push('    command:', '      - sh', '      - -ec', '      - |',
    '        exec docker-entrypoint.sh redis-server - --appendonly yes --appendfsync everysec <<REDIS_CONFIG',
    '        requirepass "$$REDIS_PASSWORD"', '        REDIS_CONFIG')
  return {filename:'compose.yaml',text:lines.join('\n')+'\n'}
}

import { describe, expect, it } from 'vitest';
import { detectApiImportFormat } from './detect';
import { importGrpcurlCommands, looksLikeGrpcurlDocument } from './grpcurl';
import {
  importSoapDocument,
  looksLikeSoapUiProject,
  looksLikeWsdlDocument,
} from './soap';
import { parseXmlDocument } from './xml';
import { buildGrpcurlCommand } from '../snippets';

describe('gRPCurl import', () => {
  it('imports multiple commands with reflection, proto options, metadata, quoting and bodies', () => {
    const script = `
# Fetch a user
grpcurl -plaintext -import-path ./proto -proto users.proto \\
  -H 'x-tenant: demo' -rpc-header 'authorization: Bearer tok' \\
  -d '{"id":"u-1","limit":5}' \\
  -rpc-timeout 5s -max-time 10s -vv -format json \\
  localhost:50051 demo.Users/GetUser

grpcurl -insecure -d '{"name":"Ada"}' api.example.test:443 demo.Greeter.SayHello
grpcurl -plaintext -d @payload.json -H 'x-trace: abc:def' localhost:6000 demo.Reflection.Describe
`;
    expect(looksLikeGrpcurlDocument(script)).toBe(true);
    expect(detectApiImportFormat(script)).toBe('grpcurl');

    const result = importGrpcurlCommands(script, { fallbackName: 'gRPC calls' });
    expect(result.collection.name).toBe('gRPC calls');
    expect(result.requestCount).toBe(3);
    expect(result.collection.items).toHaveLength(3);

    const first = result.collection.items[0];
    if (first.kind !== 'request') throw new Error('expected request');
    expect(first.name).toBe('Fetch a user');
    expect(first.method).toBe('POST');
    expect(first.url).toBe('http://localhost:50051/demo.Users/GetUser');
    expect(first.headers).toEqual([]);
    expect(first.settings).toMatchObject({ timeoutMs: 5000 });
    expect(first.body).toMatchObject({
      mode: 'grpc',
      grpcMode: 'unary',
      grpcTls: false,
      grpcSchemaName: 'users.proto',
      grpcSchemaText: '',
      grpcMessageName: '',
      grpcMetadata: 'x-tenant: demo\nauthorization: Bearer tok',
      text: '{"id":"u-1","limit":5}',
    });
    expect(
      result.warnings.some((warning) => warning.includes('users.proto')),
    ).toBe(true);
    expect(
      result.warnings.some((warning) => warning.includes('localhost:50051')),
    ).toBe(true);

    const second = result.collection.items[1];
    if (second.kind !== 'request') throw new Error('expected request');
    expect(second.name).toBe('SayHello');
    expect(second.url).toBe('https://api.example.test:443/demo.Greeter/SayHello');
    expect(second.settings.verifyTls).toBe(false);
    expect(second.body).toMatchObject({
      mode: 'grpc',
      grpcTls: true,
      grpcSchemaName: 'reflection',
      grpcMetadata: '',
      text: '{"name":"Ada"}',
    });

    const third = result.collection.items[2];
    if (third.kind !== 'request') throw new Error('expected request');
    expect(third.name).toBe('Describe');
    expect(third.url).toBe('http://localhost:6000/demo.Reflection/Describe');
    expect(third.body.grpcSchemaName).toBe('reflection');
    expect(third.body.grpcMetadata).toBe('x-trace: abc:def');
    expect(third.body.text).toBe('{}');
    expect(
      result.warnings.some((warning) => warning.includes('payload.json')),
    ).toBe(true);
  });

  it('supports attached short values, dot-qualified methods, attached -d and shell separators', () => {
    const script = `$ grpcurl -plaintext -H'x-key: a: b' -d'{"n":1}' localhost:7000 pkg.Service.Call;
grpcurl -plaintext "localhost:7000" "pkg.Service/Other"`;
    expect(looksLikeGrpcurlDocument(script)).toBe(true);
    const result = importGrpcurlCommands(script);
    expect(result.collection.items).toHaveLength(2);
    const first = result.collection.items[0];
    if (first.kind !== 'request') throw new Error('expected request');
    expect(first.url).toBe('http://localhost:7000/pkg.Service/Call');
    expect(first.body.grpcMetadata).toBe('x-key: a: b');
    expect(first.body.text).toBe('{"n":1}');
    const second = result.collection.items[1];
    if (second.kind !== 'request') throw new Error('expected request');
    expect(second.url).toBe('http://localhost:7000/pkg.Service/Other');
    expect(second.body.text).toBe('{}');
  });

  it('warns on introspection commands, missing values and invalid JSON without faking schema contents', () => {
    const script = `grpcurl -d '{"x":1' localhost:50051 pkg.Svc/Bad
grpcurl localhost:50051 list
grpcurl -proto greeting.proto -import-path ./protos -protoset compiled.protoset localhost:50051 pkg.Greeter/SayHello`;
    const result = importGrpcurlCommands(script);
    expect(result.requestCount).toBe(2);
    expect(result.warnings.some((warning) => /not valid JSON/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /list command/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('greeting.proto'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('compiled.protoset'))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('./protos'))).toBe(true);
    const invalidJson = result.collection.items[0];
    if (invalidJson.kind !== 'request') throw new Error('expected request');
    expect(invalidJson.raw.grpc_import).toMatchObject({
      source: 'grpcurl',
      reflection: true,
      target: 'localhost:50051',
      secure: true,
      plaintext: false,
    });
    expect(invalidJson.body.text).toBe('{"x":1');
    const request = result.collection.items[1];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.body.grpcSchemaText).toBe('');
    expect(request.body.grpcMessageName).toBe('');
    expect(request.body.grpcSchemaName).toBe(
      'greeting.proto, compiled.protoset',
    );
  });

  it('detects non-grpcurl curl commands as curl, not gRPCurl', () => {
    expect(looksLikeGrpcurlDocument('curl https://api.test')).toBe(false);
    expect(detectApiImportFormat('curl https://api.test')).toBe('curl');
    expect(() => importGrpcurlCommands('   ')).toThrow(/empty/);
  });

  it('builds copyable gRPCurl commands from gRPC request fields', () => {
    const command = buildGrpcurlCommand({
      url: 'https://api.test:443/demo.Greeter/SayHello',
      tls: true,
      verifyTls: false,
      timeoutMs: 5000,
      messageJson: '{"name":"Ada"}',
      metadataText: 'x-tenant: demo',
      headers: { authorization: "Bearer it's-ok" },
      schemaName: 'greeter.proto',
    });
    expect(command).toContain('# Schema source: greeter.proto');
    expect(command).toContain('grpcurl -insecure');
    expect(command).toContain("-H 'authorization: Bearer it'\\''s-ok'");
    expect(command).toContain("-H 'x-tenant: demo'");
    expect(command).toContain('-d \'{"name":"Ada"}\'');
    expect(command).toContain('-max-time 5s');
    expect(command).toContain("'api.test:443' 'demo.Greeter/SayHello'");
    const plaintext = buildGrpcurlCommand({
      url: 'http://localhost:50051/demo.Greeter/SayHello',
      tls: false,
      messageJson: '',
      schemaName: 'reflection',
    });
    expect(plaintext).toContain('grpcurl -plaintext');
    expect(plaintext).toContain("-d '{}'");
    expect(plaintext).not.toContain('Schema source');
  });
});

describe('SoapUI project import', () => {
  const project = `<?xml version="1.0" encoding="UTF-8"?>
<con:soapui-project id="proj-1" name="Calculator Project" soapui-version="5.7.0"
  xmlns:con="http://eviware.com/soapui/config"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <con:interface xsi:type="con:WsdlInterface" name="CalculatorSoapBinding" type="soap"
    namespace="http://calc.test/">
    <con:endpoints>
      <con:endpoint>http://calc.test/ws</con:endpoint>
    </con:endpoints>
    <con:operation name="Add" action="http://calc.test/Add">
      <con:call name="Add">
        <con:endpoint>http://calc.test/ws</con:endpoint>
        <con:request name="Request 1" mediaType="text/xml">
          <con:endpoint>http://calc.test/ws</con:endpoint>
          <con:request><![CDATA[<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><Add xmlns="http://calc.test/"><a>2</a><b>3</b></Add></soapenv:Body></soapenv:Envelope>]]></con:request>
          <con:credentials>
            <con:username>ada</con:username>
            <con:password>secret</con:password>
            <con:selectedAuthProfile>Basic</con:selectedAuthProfile>
          </con:credentials>
        </con:request>
      </con:call>
    </con:operation>
    <con:operation name="Subtract" action="http://calc.test/Subtract">
      <con:call name="Subtract">
        <con:request name="Request 1" mediaType="text/xml">
          <con:request><![CDATA[<soapenv:Envelope xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"><soapenv:Body><Subtract xmlns="http://calc.test/"/></soapenv:Body></soapenv:Envelope>]]></con:request>
        </con:request>
      </con:call>
    </con:operation>
  </con:interface>
  <con:restService name="Rest Service">
    <con:restResource name="Pets"/>
  </con:restService>
  <con:interface name="Rest Interface" type="rest">
    <con:restResource name="Pets"/>
  </con:interface>
</con:soapui-project>`;

  it('imports SOAP interfaces, operations, envelopes, actions and basic auth', () => {
    expect(looksLikeSoapUiProject(project)).toBe(true);
    expect(detectApiImportFormat(project)).toBe('soap');
    const result = importSoapDocument(project);
    expect(result.kind).toBe('soapui');
    expect(result.collection.name).toBe('Calculator Project');
    expect(result.requestCount).toBe(2);
    expect(result.collection.items).toHaveLength(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    expect(folder.name).toBe('CalculatorSoapBinding');
    expect(folder.items).toHaveLength(2);

    const add = folder.items[0];
    if (add.kind !== 'request') throw new Error('expected request');
    expect(add.name).toBe('Add');
    expect(add.method).toBe('POST');
    expect(add.url).toBe('http://calc.test/ws');
    expect(add.headers).toEqual([
      { key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true },
      { key: 'SOAPAction', value: '"http://calc.test/Add"', enabled: true },
    ]);
    expect(add.auth).toMatchObject({ type: 'basic', username: 'ada', password: 'secret' });
    expect(add.body).toMatchObject({ mode: 'raw', rawType: 'xml' });
    expect(add.body.text).toContain('<Add xmlns="http://calc.test/">');

    const subtract = folder.items[1];
    if (subtract.kind !== 'request') throw new Error('expected request');
    expect(subtract.name).toBe('Subtract');
    expect(subtract.url).toBe('http://calc.test/ws');
    expect(subtract.headers).toEqual([
      {
        key: 'Content-Type',
        value: 'application/soap+xml; charset=utf-8; action="http://calc.test/Subtract"',
        enabled: true,
      },
    ]);
    expect(subtract.auth.type).toBe('inherit');
    expect(
      result.warnings.some((warning) => /REST service/i.test(warning)),
    ).toBe(true);
    expect(
      result.warnings.some((warning) => /REST interface/i.test(warning)),
    ).toBe(true);
  });

  it('generates placeholders for SoapUI operations without saved requests', () => {
    const doc = `<soapui-project name="Ops" xmlns:con="http://eviware.com/soapui/config">
      <con:interface name="Svc" type="soap" namespace="http://svc.test/">
        <con:endpoint>https://svc.test/soap</con:endpoint>
        <con:operation name="Ping" action="http://svc.test/Ping"/>
      </con:interface>
    </soapui-project>`;
    const result = importSoapDocument(doc);
    expect(result.requestCount).toBe(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const req = folder.items[0];
    if (req.kind !== 'request') throw new Error('expected request');
    expect(req.name).toBe('Ping');
    expect(req.body.text).toContain('http://schemas.xmlsoap.org/soap/envelope/');
    expect(req.body.text).toContain('Ping');
    expect(result.warnings.some((warning) => /placeholder/i.test(warning))).toBe(true);
  });
});

describe('WSDL import', () => {
  const wsdl11 = `<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
    xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/"
    xmlns:xsd="http://www.w3.org/2001/XMLSchema"
    xmlns:tns="http://calc.test/"
    targetNamespace="http://calc.test/" name="CalculatorService">
    <wsdl:types>
      <xsd:schema targetNamespace="http://calc.test/" elementFormDefault="qualified">
        <xsd:element name="Add" type="tns:AddType"/>
        <xsd:complexType name="AddType">
          <xsd:sequence>
            <xsd:element name="a" type="xsd:int"/>
            <xsd:element name="b" type="xsd:int"/>
          </xsd:sequence>
        </xsd:complexType>
      </xsd:schema>
    </wsdl:types>
    <wsdl:message name="AddRequest"><wsdl:part name="parameters" element="tns:Add"/></wsdl:message>
    <wsdl:message name="AddResponse"><wsdl:part name="parameters" element="tns:Add"/></wsdl:message>
    <wsdl:message name="EchoRequest"><wsdl:part name="arg0" type="xsd:string"/></wsdl:message>
    <wsdl:portType name="CalculatorSoap">
      <wsdl:operation name="Add">
        <wsdl:input message="tns:AddRequest"/>
        <wsdl:output message="tns:AddResponse"/>
      </wsdl:operation>
      <wsdl:operation name="Echo">
        <wsdl:input message="tns:EchoRequest"/>
      </wsdl:operation>
    </wsdl:portType>
    <wsdl:binding name="CalculatorSoapBinding" type="tns:CalculatorSoap">
      <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
      <wsdl:operation name="Add">
        <soap:operation soapAction="http://calc.test/Add"/>
        <wsdl:input><soap:body use="literal"/></wsdl:input>
      </wsdl:operation>
      <wsdl:operation name="Echo">
        <soap:operation soapAction="http://calc.test/Echo" style="rpc"/>
        <wsdl:input><soap:body use="literal" namespace="http://calc.test/"/></wsdl:input>
      </wsdl:operation>
    </wsdl:binding>
    <wsdl:service name="CalculatorService">
      <wsdl:port name="CalculatorSoapPort" binding="tns:CalculatorSoapBinding">
        <soap:address location="http://calc.test/soap"/>
      </wsdl:port>
    </wsdl:service>
  </wsdl:definitions>`;

  it('imports WSDL 1.1 document/literal and rpc operations with envelope placeholders', () => {
    expect(looksLikeWsdlDocument(wsdl11)).toBe(true);
    expect(detectApiImportFormat(wsdl11)).toBe('soap');
    const result = importSoapDocument(wsdl11);
    expect(result.kind).toBe('wsdl');
    expect(result.collection.name).toBe('CalculatorService');
    expect(result.requestCount).toBe(2);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    expect(folder.name).toBe('CalculatorService · CalculatorSoapPort');
    expect(folder.items).toHaveLength(2);

    const add = folder.items[0];
    if (add.kind !== 'request') throw new Error('expected request');
    expect(add.name).toBe('Add');
    expect(add.url).toBe('http://calc.test/soap');
    expect(add.headers).toEqual([
      { key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true },
      { key: 'SOAPAction', value: '"http://calc.test/Add"', enabled: true },
    ]);
    expect(add.body.mode).toBe('raw');
    expect(add.body.rawType).toBe('xml');
    expect(add.body.text).toContain(
      'xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"',
    );
    expect(add.body.text).toContain('xmlns:tns="http://calc.test/"');
    expect(add.body.text).toMatch(/<tns:Add[^>]*>/);
    expect(add.body.text).toMatch(/<tns:a\/>/);
    expect(add.body.text).toMatch(/<tns:b\/>/);

    const echo = folder.items[1];
    if (echo.kind !== 'request') throw new Error('expected request');
    expect(echo.name).toBe('Echo');
    expect(echo.body.text).toMatch(/<tns:Echo[^>]*>/);
    expect(echo.body.text).toMatch(/<tns:arg0\/>/);
  });

  it('imports WSDL 1.1 SOAP 1.2 bindings and warns for unresolved imports, security, MTOM and non-SOAP ports', () => {
    const wsdl = `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/"
      xmlns:soap12="http://schemas.xmlsoap.org/wsdl/soap12/"
      xmlns:http="http://schemas.xmlsoap.org/wsdl/http/"
      xmlns:xsd="http://www.w3.org/2001/XMLSchema"
      xmlns:tns="http://secure.test/" targetNamespace="http://secure.test/"
      name="SecureService">
      <import namespace="http://other.test/" location="other.wsdl"/>
      <types>
        <xsd:schema targetNamespace="http://secure.test/" elementFormDefault="qualified">
          <xsd:import namespace="http://common.test/" schemaLocation="common.xsd"/>
          <xsd:element name="Ping" type="xsd:string"/>
        </xsd:schema>
        <wsp:Policy xmlns:wsp="http://schemas.xmlsoap.org/ws/2004/09/policy">
          <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"/>
          <wsoma:OptimizedMimeSerialization xmlns:wsoma="http://schemas.xmlsoap.org/ws/2004/08/addressing/policy"/>
        </wsp:Policy>
      </types>
      <message name="PingRequest"><part name="parameters" element="tns:Ping"/></message>
      <portType name="SecurePortType">
        <operation name="Ping"><input message="tns:PingRequest"/></operation>
      </portType>
      <binding name="SecureSoap12Binding" type="tns:SecurePortType">
        <soap12:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
        <operation name="Ping">
          <soap12:operation soapAction="http://secure.test/Ping"/>
          <input><soap12:body use="literal"/></input>
        </operation>
      </binding>
      <binding name="SecureHttpGetBinding" type="tns:SecurePortType">
        <http:binding verb="GET"/>
      </binding>
      <service name="SecureService">
        <port name="SecureSoap12Port" binding="tns:SecureSoap12Binding">
          <soap12:address location="https://secure.test/soap"/>
        </port>
        <port name="SecureHttpGetPort" binding="tns:SecureHttpGetBinding">
          <http:address location="https://secure.test/soap"/>
        </port>
      </service>
    </definitions>`;
    const result = importSoapDocument(wsdl);
    expect(result.requestCount).toBe(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    expect(folder.name).toBe('SecureService · SecureSoap12Port');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.headers).toEqual([
      {
        key: 'Content-Type',
        value: 'application/soap+xml; charset=utf-8; action="http://secure.test/Ping"',
        enabled: true,
      },
    ]);
    expect(request.body.text).toContain(
      'xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"',
    );
    expect(request.body.text).toMatch(/<tns:Ping[^>]*\/>/);
    expect(result.warnings.some((warning) => /WSDL import/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /schema import/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /WS-Security/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /MTOM/i.test(warning))).toBe(true);
    expect(result.warnings.some((warning) => /non-SOAP/i.test(warning))).toBe(true);
  });

  it('imports WSDL 2.0 description/interface/binding/service documents', () => {
    const wsdl2 = `<description xmlns="http://www.w3.org/ns/wsdl"
      xmlns:tns="http://weather.test/"
      xmlns:wsoap="http://www.w3.org/ns/wsdl/soap"
      xmlns:xs="http://www.w3.org/2001/XMLSchema"
      targetNamespace="http://weather.test/" name="WeatherService">
      <types>
        <xs:schema targetNamespace="http://weather.test/" elementFormDefault="qualified">
          <xs:element name="GetForecast">
            <xs:complexType>
              <xs:sequence>
                <xs:element name="city" type="xs:string"/>
              </xs:sequence>
            </xs:complexType>
          </xs:element>
        </xs:schema>
      </types>
      <interface name="WeatherInterface">
        <operation name="GetForecast" pattern="http://www.w3.org/ns/wsdl/in-out">
          <input messageLabel="In" element="tns:GetForecast"/>
          <output messageLabel="Out" element="tns:GetForecast"/>
        </operation>
      </interface>
      <binding name="WeatherSoapBinding" interface="tns:WeatherInterface">
        <wsoap:binding protocol="http://www.w3.org/ns/soap" soapVersion="1.2"/>
        <operation ref="tns:GetForecast">
          <wsoap:operation soapAction="http://weather.test/GetForecast"/>
        </operation>
      </binding>
      <service name="WeatherService">
        <endpoint name="WeatherEndpoint" binding="tns:WeatherSoapBinding">
          <wsoap:address location="https://weather.test/soap"/>
        </endpoint>
      </service>
    </description>`;
    expect(looksLikeWsdlDocument(wsdl2)).toBe(true);
    expect(detectApiImportFormat(wsdl2)).toBe('soap');
    const result = importSoapDocument(wsdl2);
    expect(result.kind).toBe('wsdl');
    expect(result.collection.name).toBe('WeatherService');
    expect(result.requestCount).toBe(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    expect(folder.name).toBe('WeatherService · WeatherEndpoint');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.name).toBe('GetForecast');
    expect(request.url).toBe('https://weather.test/soap');
    expect(request.headers).toEqual([
      {
        key: 'Content-Type',
        value:
          'application/soap+xml; charset=utf-8; action="http://weather.test/GetForecast"',
        enabled: true,
      },
    ]);
    expect(request.body.text).toContain(
      'xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"',
    );
    expect(request.body.text).toContain('xmlns:tns="http://weather.test/"');
    expect(request.body.text).toMatch(/<tns:GetForecast[^>]*>/);
    expect(request.body.text).toMatch(/<tns:city\/>/);
  });

  it('imports standard WSDL 2.0 SOAP binding attributes, wsoap:action and inline endpoint addresses', () => {
    const wsdl2 = `<description xmlns="http://www.w3.org/ns/wsdl"
      xmlns:wsoap="http://www.w3.org/ns/wsdl/soap"
      xmlns:xs="http://www.w3.org/2001/XMLSchema"
      xmlns:tns="http://example.test/"
      targetNamespace="http://example.test/">
      <types>
        <xs:schema targetNamespace="http://example.test/" elementFormDefault="qualified">
          <xs:element name="Hello" type="xs:string"/>
        </xs:schema>
      </types>
      <interface name="helloInterface">
        <operation name="Hello" pattern="http://www.w3.org/ns/wsdl/in-out">
          <input messageLabel="In" element="tns:Hello"/>
        </operation>
      </interface>
      <binding name="helloBinding" interface="tns:helloInterface"
        type="http://www.w3.org/ns/wsdl/soap"
        wsoap:protocol="http://www.w3.org/2003/05/soap/bindings/HTTP/">
        <operation ref="tns:Hello" wsoap:action="http://example.test/Hello"/>
      </binding>
      <binding name="httpBinding" interface="tns:helloInterface"
        type="http://www.w3.org/ns/wsdl/http"/>
      <service name="helloService">
        <endpoint name="helloEndpoint" binding="tns:helloBinding"
          address="https://example.test/Hello"/>
      </service>
      <service name="httpService">
        <endpoint name="httpEndpoint" binding="tns:httpBinding"
          address="https://example.test/http"/>
      </service>
    </description>`;
    const result = importSoapDocument(wsdl2);
    // Default WSDL 2.0 SOAP version is 1.2.
    expect(result.requestCount).toBe(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    expect(folder.name).toBe('helloService · helloEndpoint');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.name).toBe('Hello');
    expect(request.url).toBe('https://example.test/Hello');
    expect(request.headers).toEqual([
      {
        key: 'Content-Type',
        value:
          'application/soap+xml; charset=utf-8; action="http://example.test/Hello"',
        enabled: true,
      },
    ]);
    expect(request.body.text).toContain(
      'xmlns:soapenv="http://www.w3.org/2003/05/soap-envelope"',
    );
    expect(request.body.text).toMatch(/<tns:Hello[^>]*\/>/);
    expect(result.warnings.some((warning) => /non-SOAP/i.test(warning))).toBe(true);
  });

  it('honors an explicit WSDL 2.0 wsoap:version="1.1" for SOAP 1.1 requests', () => {
    const wsdl2 = `<description xmlns="http://www.w3.org/ns/wsdl"
      xmlns:wsoap="http://www.w3.org/ns/wsdl/soap"
      xmlns:xs="http://www.w3.org/2001/XMLSchema"
      xmlns:tns="http://ping.test/" targetNamespace="http://ping.test/">
      <types>
        <xs:schema targetNamespace="http://ping.test/" elementFormDefault="qualified">
          <xs:element name="Ping" type="xs:string"/>
        </xs:schema>
      </types>
      <interface name="PingInterface">
        <operation name="Ping">
          <input messageLabel="In" element="tns:Ping"/>
        </operation>
      </interface>
      <binding name="PingSoap11Binding" interface="tns:PingInterface"
        type="http://www.w3.org/ns/wsdl/soap" wsoap:version="1.1"
        wsoap:protocol="http://www.w3.org/ns/soap11/bindings/HTTP/">
        <operation ref="tns:Ping" wsoap:action="http://ping.test/Ping"/>
      </binding>
      <service name="PingService">
        <endpoint name="PingEndpoint" binding="tns:PingSoap11Binding"
          address="https://ping.test/soap"/>
      </service>
    </description>`;
    const result = importSoapDocument(wsdl2);
    expect(result.requestCount).toBe(1);
    const folder = result.collection.items[0];
    if (folder.kind !== 'folder') throw new Error('expected folder');
    const request = folder.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.headers).toEqual([
      { key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true },
      { key: 'SOAPAction', value: '"http://ping.test/Ping"', enabled: true },
    ]);
    expect(request.body.text).toContain(
      'xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"',
    );
  });

  it('rejects malformed or unsafe XML cleanly', () => {
    expect(() =>
      parseXmlDocument('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>'),
    ).toThrow(/DOCTYPE/i);
    expect(() => parseXmlDocument('<root><unclosed></root>')).toThrow();
    const deep = `${'<a>'.repeat(80)}${'</a>'.repeat(80)}`;
    expect(() => parseXmlDocument(deep)).toThrow(/deeper|not closed/i);
    expect(() => importSoapDocument('<root/>')).toThrow(/Unsupported XML root/);
  });
});

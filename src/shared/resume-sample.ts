import type { ResumeDoc, ResumeHeader } from './resume.ts';

// Образец оформления (08 ON-08, 19 RS-19): вымышленный соискатель — как в демо-профиле макета. Реальных людей и компаний здесь нет.

export const SAMPLE_HEADER: ResumeHeader = {
  name: 'Alex Demin',
  city: 'Yerevan, Armenia',
  email: 'alex.demo@example.com',
  phone: '+374 55 000 000',
  linkedin: 'linkedin.com/in/demo-alex',
  telegram: '@demo_alex',
  availability: 'Remote / open to relocation',
  languages: 'English (C1), Russian (Native)',
  education: 'Applied Computer Science — Demo State University',
};

export const SAMPLE_DOC: ResumeDoc = {
  summary:
    'Business analyst with 6+ years in payments and e-commerce: integrations, requirements and process design for teams of 5–15 engineers. Strongest in turning messy bank and partner flows into clear specifications.',
  places: [
    {
      title: 'Senior Business Analyst',
      company: 'Lumen Pay',
      domain: 'payment platform',
      dates: 'March 2021 — Present',
      bullets: [
        'Designed automated payment reconciliation with three partner banks: requirements, statement formats, matching rules and API specification; manual checks dropped from 2 days to 2 hours a month.',
        'Defined the onboarding flow for merchants together with risk and legal teams; time to first payment fell from 9 to 4 days.',
        'Led discovery for the refunds API: interviews with 12 merchants, BPMN of current and target process, backlog for two sprints.',
      ],
    },
    {
      title: 'Business Analyst',
      company: 'Shopline',
      domain: 'e-commerce marketplace',
      dates: 'June 2018 — February 2021',
      bullets: [
        'Specified marketplace integrations with 20+ sellers via REST API and CSV feeds; wrote the integration guide used by partner developers.',
        'Introduced acceptance criteria and a definition of ready for the catalogue team; returned tickets fell by a third.',
      ],
    },
    {
      title: 'Junior Analyst',
      company: 'Brightsoft',
      domain: 'software outsourcing',
      dates: 'September 2016 — May 2018',
      bullets: ['Documented requirements and test cases for an insurance claims portal; supported UAT with the client team.'],
    },
  ],
  skills: [
    { group: 'Analysis', items: ['Requirements', 'User stories', 'BPMN', 'UML', 'Process modelling'] },
    { group: 'Integrations', items: ['REST API', 'OpenAPI', 'Webhooks', 'CSV feeds'] },
    { group: 'Tools', items: ['SQL', 'Jira', 'Confluence', 'Postman', 'Figma'] },
  ],
  languages: SAMPLE_HEADER.languages,
  education: SAMPLE_HEADER.education,
  coverage: [],
};
